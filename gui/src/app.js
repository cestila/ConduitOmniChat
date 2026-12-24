// Conduit GUI Application Client Logic
// Bridges the Tauri webview UI with conduitd via the gRPC shell API

const state = {
  appStartTime: 0,
  conversations: [],
  activeConversationId: null,
  activeFilter: 'all',
  activeAccountId: null,
  accounts: [],
  plugins: [],
  contacts: [],
  isSearching: false,
  pollVoters: { open: false, loading: false, messageId: '', optionId: '', question: '', groups: [], voters: [] },
  typingByConversation: {},
  presenceByUser: {},
  selection: { active: false, ids: [] },
  reactionPicker: { open: false, messageId: '' },
  reactionsPopover: { open: false, messageId: '', emoji: '', senders: [], includesMe: false },
  quickFilter: 'all', // Filtros rápidos: all | unread | pinned | archived
  folders: [], // Carpetas (Telegram DialogFilters)
  activeFolderId: null,
  inChatSearch: { open: false, query: '', matches: [], index: 0 },
  conversationMenu: { open: false, conversationId: null },
  language: 'es',
  timezone: '',
  lastUnreadBadge: -1,
  createPoll: { open: false, error: '' },
  activeServerId: null, // Servidor/supergrupo abierto en modo drill-down (null = lista unificada)
  messageCache: new Map(), // convId -> { messages: [], lastFetch: number }
  pinnedMessages: new Map(), // convId -> ProtoMessage[]
  lastConversationsHash: '', // Para evitar re-renderizados innecesarios del sidebar
  pendingAttachments: [], // Adjuntos listos para enviar (se limpian al enviar)
  activeReply: null, // Cita activa en el compositor { id, sender, body }
  activeEditMessage: null, // Edición activa en el compositor { id, body }
  forwardTargetMessage: null, // Mensaje seleccionado para reenvío
  infoPanel: {
    open: false,
    kind: null, // 'contact' | 'group'
    conversationId: null,
    contactId: null,
    loading: false,
    trigger: null, // Elemento que abrió el panel, para devolverle el foco al cerrar
    details: {}, // convId -> última GetConversationDetails conocida (miembros persistidos)
    actionBusy: false, // Mutación de admin de grupo en curso
    actionError: '', // Motivo visible cuando el proveedor rechaza una acción
    confirm: null, // Confirmación pendiente: { action: 'remove' | 'leave', remoteId, name }
    addMember: {
      open: false,
      query: '',
      directory: [], // Candidatos del directorio del proveedor (SearchDirectory)
      directoryError: '', // Aviso cuando el directorio no está disponible
      directoryLoading: false,
      directoryTimer: null
    }
  },
  audioRecorder: {
    stream: null,
    mediaRecorder: null,
    chunks: [],
    timerInterval: null,
    startTime: 0,
    isRecording: false
  }
};

// DOM Elements
const el = {
  conversationList: document.getElementById('conversation-list'),
  serverNavHeader: document.getElementById('server-nav-header'),
  serverNavTitle: document.getElementById('server-nav-title'),
  serverNavCount: document.getElementById('server-nav-count'),
  btnServerBack: document.getElementById('btn-server-back'),
  chatFiltersContainer: document.getElementById('chat-filters-container'),
  messagesContainer: document.getElementById('messages-container'),
  btnScrollBottom: document.getElementById('btn-scroll-bottom'),
  scrollBottomBadge: document.getElementById('scroll-bottom-badge'),
  chatProgressBar: document.getElementById('chat-progress-bar'),
  pinnedMessageBanner: document.getElementById('pinned-message-banner'),
  pinnedBannerText: document.getElementById('pinned-banner-text'),
  pinnedBannerContent: document.getElementById('pinned-banner-content'),
  syncProgressModal: document.getElementById('sync-progress-modal'),
  syncProgressBar: document.getElementById('sync-progress-bar'),
  syncProgressCount: document.getElementById('sync-progress-count'),
  syncProgressDetail: document.getElementById('sync-progress-detail'),
  syncProgressClose: document.getElementById('sync-progress-close'),
  btnUnpinBanner: document.getElementById('btn-unpin-banner'),
  messageInput: document.getElementById('message-input'),
  btnSend: document.getElementById('btn-send-message'),
  composer: document.getElementById('chat-composer'),
  composerAttachments: document.getElementById('composer-attachments'),
  composerLeftNotice: document.getElementById('composer-left-notice'),
  composerReplyPreview: document.getElementById('composer-reply-preview'),
  replyPreviewSender: document.getElementById('reply-preview-sender'),
  replyPreviewText: document.getElementById('reply-preview-text'),
  btnCancelReply: document.getElementById('btn-cancel-reply'),
  composerEditPreview: document.getElementById('composer-edit-preview'),
  editPreviewText: document.getElementById('edit-preview-text'),
  btnCancelEdit: document.getElementById('btn-cancel-edit'),
  btnComposerTools: document.getElementById('btn-composer-tools'),
  composerToolsMenu: document.getElementById('composer-tools-menu'),
  composerToolsDot: document.getElementById('composer-tools-dot'),
  btnAttachFile: document.getElementById('btn-attach-file'),
  btnEmojiPicker: document.getElementById('btn-emoji-picker'),
  btnCreatePoll: document.getElementById('btn-create-poll'),
  btnShareLocation: document.getElementById('btn-share-location'),
  btnShareContact: document.getElementById('btn-share-contact'),
  btnToggleFormatBar: document.getElementById('btn-toggle-format-bar'),
  composerFormatBar: document.getElementById('composer-format-bar'),
  emojiPanel: document.getElementById('emoji-panel'),
  chatSearchInput: document.getElementById('chat-search-input'),
  searchClearBtn: document.getElementById('search-clear-btn'),
  activeChatTitle: document.getElementById('active-chat-title'),
  activeChatSubtitle: document.getElementById('active-chat-subtitle'),
  activeChatAvatar: document.getElementById('active-chat-avatar'),
  channelSelect: document.getElementById('channel-select'),
  channelSelectorWrapper: document.getElementById('channel-selector-wrapper'),
  daemonStatusIndicator: document.getElementById('daemon-status-indicator'),
  daemonStatusText: document.getElementById('daemon-status-text'),
  filterChips: document.querySelectorAll('.filter-chip'),
  accountsPills: document.getElementById('accounts-pills'),
  accountsGrid: document.getElementById('accounts-grid'),
  pluginsList: document.getElementById('plugins-list'),
  
  // Vistas
  viewChat: document.getElementById('view-chat'),
  viewAccounts: document.getElementById('view-accounts'),
  viewContacts: document.getElementById('view-contacts'),
  viewPlugins: document.getElementById('view-plugins'),
  viewSettings: document.getElementById('view-settings'),
  
  // Botones de navegación
  tabAllConvs: document.getElementById('tab-all-convs'),
  btnOpenAccounts: document.getElementById('btn-open-accounts'),
  btnContacts: document.getElementById('btn-contacts'),
  btnPlugins: document.getElementById('btn-plugins'),
  btnSettings: document.getElementById('btn-settings'),
  btnRefreshChats: document.getElementById('btn-refresh-chats'),
  btnRestartApp: document.getElementById('btn-restart-app'),
  settingDaemonInfoText: document.getElementById('setting-daemon-info-text'),
  btnSettingRestartDaemon: document.getElementById('btn-setting-restart-daemon'),
  btnSettingRestartApp: document.getElementById('btn-setting-restart-app'),

  // Plugins & Updates & About
  pluginsUpdateBadge: document.getElementById('plugins-update-badge'),
  btnCheckPluginUpdates: document.getElementById('btn-check-plugin-updates'),
  btnUpdateAllPlugins: document.getElementById('btn-update-all-plugins'),
  pluginCustomRepoInput: document.getElementById('plugin-custom-repo-input'),
  btnInstallCustomPlugin: document.getElementById('btn-install-custom-plugin'),
  pluginsActionFeedback: document.getElementById('plugins-action-feedback'),
  aboutGuiVersion: document.getElementById('about-gui-version'),
  aboutCoreVersion: document.getElementById('about-core-version'),
  aboutSdkProtocol: document.getElementById('about-sdk-protocol'),
  aboutTuiVersion: document.getElementById('about-tui-version'),
  aboutPackaging: document.getElementById('about-packaging'),
  aboutCheckedAt: document.getElementById('about-checked-at'),
  aboutPluginsTbody: document.getElementById('about-plugins-tbody'),
  btnCheckUpdates: document.getElementById('btn-check-updates'),
  aboutUpdateStatus: document.getElementById('about-update-status'),

  // Contactos Unificados
  contactsList: document.getElementById('contacts-list'),
  contactsSearchInput: document.getElementById('contacts-search-input'),
  btnSyncContacts: document.getElementById('btn-sync-contacts'),
  contactsSyncStatus: document.getElementById('contacts-sync-status'),

  // Panel de información de contacto / grupo
  btnChatInfo: document.getElementById('btn-chat-info'),
  chatInfoDrawer: document.getElementById('chat-info-drawer'),
  chatInfoBackdrop: document.getElementById('chat-info-backdrop'),
  chatInfoTitle: document.getElementById('chat-info-title'),
  chatInfoBody: document.getElementById('chat-info-body'),
  btnChatInfoClose: document.getElementById('btn-chat-info-close'),

  // Alta de cuenta y credenciales por proveedor
  newAccountProvider: document.getElementById('new-account-provider'),
  newAccountLabel: document.getElementById('new-account-label'),
  newAccountIdentifier: document.getElementById('new-account-identifier'),
  accountCredentialFields: document.getElementById('account-credential-fields'),
  accountCredentialHint: document.getElementById('account-credential-hint'),

  // Modal de Reenvío
  forwardModal: document.getElementById('forward-modal'),
  forwardBtnClose: document.getElementById('forward-btn-close'),
  forwardPreview: document.getElementById('forward-preview'),
  forwardSearchInput: document.getElementById('forward-search-input'),
  forwardConvList: document.getElementById('forward-conversation-list'),

  // Grabador de notas de voz
  btnRecordAudio: document.getElementById('btn-record-audio'),
  voiceRecorderBar: document.getElementById('voice-recorder-bar'),
  voiceRecorderTimer: document.getElementById('voice-recorder-timer'),
  btnVoiceCancel: document.getElementById('btn-voice-cancel'),
  btnVoiceSend: document.getElementById('btn-voice-send')
};

// Inicialización
document.addEventListener('DOMContentLoaded', async () => {
  state.appStartTime = Math.floor(Date.now() / 1000);
  setupEventListeners();
  await checkDaemonStatus();
  await loadSettings();
  await loadPlugins();
  await loadConversations();
  await loadContacts();
  await loadAccounts();
  await loadAboutInfo();
  setupRealtimeEvents();
  setupAppUpdateEvents();
  if (state.appInfo && state.appInfo.selfUpdateSupported === false && window.conduitAPI.checkUpdates) {
    checkForUpdates(false, { background: true });
  }

  // Polling de salud cada 10s
  setInterval(checkDaemonStatus, 10000);
});

// Comprobar estado de conduitd
async function checkDaemonStatus() {
  try {
    const status = await window.conduitAPI.getStatus();
    let daemonInfo = null;
    if (window.conduitAPI.getDaemonInfo) {
      try { daemonInfo = await window.conduitAPI.getDaemonInfo(); } catch (_) {}
    }

    if (status && !status.error) {
      state.daemonStatus = status;
      const coreVer = status.core_version || '1.0';
      el.daemonStatusIndicator.querySelector('.status-dot').className = 'status-dot online';
      const mode = (daemonInfo && daemonInfo.isOwned) ? `Sidecar [PID ${daemonInfo.pid}]` : `v${coreVer}`;
      el.daemonStatusText.textContent = `conduitd ${mode} OK`;

      if (el.settingDaemonInfoText) {
        if (daemonInfo && daemonInfo.isOwned) {
          el.settingDaemonInfoText.textContent = `Gestionado automáticamente por Tauri como Sidecar (PID ${daemonInfo.pid}, Puerto ${daemonInfo.port || 50051}).`;
        } else if (daemonInfo && daemonInfo.isRunning) {
          el.settingDaemonInfoText.textContent = `Conectado a demonio externo en 127.0.0.1:${daemonInfo.port || 50051}.`;
        } else {
          el.settingDaemonInfoText.textContent = `En línea (v${coreVer}).`;
        }
      }
    } else {
      markDaemonOffline(status ? status.error : 'Desconectado');
    }
  } catch (err) {
    markDaemonOffline(err.message);
  }
}

function markDaemonOffline(msg) {
  el.daemonStatusIndicator.querySelector('.status-dot').className = 'status-dot offline';
  el.daemonStatusText.textContent = `conduitd Offline (${msg})`;
  if (el.settingDaemonInfoText) {
    el.settingDaemonInfoText.textContent = `Demonio fuera de línea (${msg}).`;
  }
}

// Cargar y mostrar lista de conversaciones
async function loadConversations() {
  try {
    const convs = await window.conduitAPI.listConversations(200, 0);
    state.conversations = convs || [];
    renderConversations();
    if (typeof loadFolders === 'function') {
      loadFolders(state.activeAccountId || '');
    }

    // Restaurar conversación previa guardada en localStorage o seleccionar la más reciente
    const savedActiveId = localStorage.getItem('conduit_active_conversation_id');
    if (!state.activeConversationId) {
      if (savedActiveId && state.conversations.some(c => c.id === savedActiveId)) {
        selectConversation(savedActiveId);
      } else if (state.conversations.length > 0) {
        const sorted = [...state.conversations].sort((a, b) => (b.last_message_at_unix || 0) - (a.last_message_at_unix || 0));
        selectConversation(sorted[0].id);
      }
    }
  } catch (err) {
    el.conversationList.innerHTML = `<div class="loading-state" style="color:var(--danger)">Error al cargar chats: ${err.message}</div>`;
  }
}

// --- Fase 3: filtros rápidos, carpetas y búsqueda dentro del chat ---
// Los helpers puros viven en gui/src/js/chat-organization.js (Fase 3: primer
// módulo extraído); las funciones de app.js los delegan cuando el módulo está
// cargado y conservan el fallback local para no romper el harness sin módulo.
function chatOrgModule() {
  return (typeof window !== 'undefined' && window.ConduitChatOrg) ? window.ConduitChatOrg : null;
}

function applyQuickFiltersAndFolder(conversationsList) {
  const mod = chatOrgModule();
  if (mod) return mod.applyQuickFiltersAndFolder(conversationsList, state.quickFilter, state.activeFolderId, state.folders);
  let out = conversationsList;
  if (state.quickFilter === 'unread') {
    out = out.filter(c => (c.unread_count || 0) > 0 || c.unread_marked);
  } else if (state.quickFilter === 'pinned') {
    out = out.filter(c => c.pinned);
  } else if (state.quickFilter === 'archived') {
    out = out.filter(c => c.archived);
  } else {
    out = out.filter(c => !c.archived);
  }
  if (state.activeFolderId) {
    const folder = (state.folders || []).find(f => f.id === state.activeFolderId);
    if (folder) out = out.filter(c => conversationMatchesFolder(c, folder));
  }
  return out;
}

function parseFolderFilter(folder) {
  const mod = chatOrgModule();
  if (mod) return mod.parseFolderFilter(folder);
  if (!folder || !folder.filter_json) return {};
  try { return JSON.parse(folder.filter_json); } catch (_) { return {}; }
}

function conversationMatchesFolder(conv, folder) {
  const mod = chatOrgModule();
  if (mod) return mod.conversationMatchesFolder(conv, folder);
  const flt = parseFolderFilter(folder);
  const include = Array.isArray(flt.include) ? flt.include : [];
  const exclude = Array.isArray(flt.exclude) ? flt.exclude : [];
  const peerIds = [conv.contact_phone, conv.id, conv.server_id].filter(Boolean).map(String);
  if (include.length > 0 && !include.some(id => peerIds.some(peer => peer === String(id) || peer.includes(String(id))))) {
    return false;
  }
  if (exclude.some(id => peerIds.some(peer => peer === String(id)))) return false;
  if (flt.groups && !conv.is_group) return false;
  if (flt.contacts && conv.is_group) return false;
  if (flt.exclude_archived && conv.archived) return false;
  return true;
}

function isConversationMuted(conv) {
  const mod = chatOrgModule();
  if (mod) return mod.isConversationMuted(conv);
  const until = Number((conv && conv.muted_until_unix) || 0);
  if (until === 0) return false;
  if (until < 0) return true;
  return until * 1000 > Date.now();
}

function renderQuickFilterBar() {
  const container = document.getElementById('quick-filters-container');
  if (!container) return;
  const defs = [
    { id: 'all', label: 'Todos' },
    { id: 'unread', label: 'No leídos' },
    { id: 'pinned', label: 'Fijados' },
    { id: 'archived', label: 'Archivados' },
  ];
  container.innerHTML = defs.map(d => `<button class="filter-chip quick-filter-chip ${state.quickFilter === d.id ? 'active' : ''}" data-quick-filter="${d.id}">${d.label}</button>`).join('');
  if (typeof container.querySelectorAll === 'function') {
    container.querySelectorAll('.quick-filter-chip').forEach(chip => {
      chip.addEventListener('click', () => setQuickFilter(chip.dataset.quickFilter));
    });
  }
}

function setQuickFilter(filter) {
  state.quickFilter = filter || 'all';
  state.lastConversationsHash = '';
  renderQuickFilterBar();
  renderConversations();
}

function renderFoldersBar() {
  const container = document.getElementById('folders-container');
  if (!container) return;
  if (!state.folders || state.folders.length === 0) {
    container.innerHTML = '';
    if (container.classList) container.classList.add('hidden');
    return;
  }
  if (container.classList) container.classList.remove('hidden');
  container.innerHTML = state.folders.map(f => `<button class="filter-chip folder-chip ${state.activeFolderId === f.id ? 'active' : ''}" data-folder-id="${escapeHTML(f.id)}">${escapeHTML(f.title || 'Carpeta')}</button>`).join('');
  if (typeof container.querySelectorAll === 'function') {
    container.querySelectorAll('.folder-chip').forEach(chip => {
      chip.addEventListener('click', () => setActiveFolder(chip.dataset.folderId));
    });
  }
}

function setActiveFolder(folderId) {
  state.activeFolderId = state.activeFolderId === folderId ? null : folderId;
  state.lastConversationsHash = '';
  renderFoldersBar();
  renderConversations();
}

async function loadFolders(accountId) {
  if (!window.conduitAPI || typeof window.conduitAPI.listFolders !== 'function') return;
  try {
    const res = await window.conduitAPI.listFolders(accountId || '');
    state.folders = (res && res.folders) || [];
    renderFoldersBar();
    renderConversations();
  } catch (_) {
    state.folders = [];
  }
}

function openConversationMenu(conversationId, evt) {
  if (evt && typeof evt.preventDefault === 'function') evt.preventDefault();
  state.conversationMenu = { open: true, conversationId };
  renderConversationMenu();
}

function closeConversationMenu() {
  state.conversationMenu = { open: false, conversationId: null };
  renderConversationMenu();
}

function renderConversationMenu() {
  const overlay = document.getElementById('conversation-menu-modal');
  if (!overlay) return;
  if (!state.conversationMenu.open || !state.conversationMenu.conversationId) {
    overlay.innerHTML = '';
    if (overlay.classList) overlay.classList.add('hidden');
    return;
  }
  const conv = state.conversations.find(c => c.id === state.conversationMenu.conversationId);
  if (!conv) {
    closeConversationMenu();
    return;
  }
  const muted = isConversationMuted(conv);
  if (overlay.classList) overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="conv-menu-sheet" role="menu">
      <div class="conv-menu-title">${escapeHTML(conv.title || 'Chat')}</div>
      <button class="conv-menu-item" data-conv-action="archive">${conv.archived ? 'Desarchivar' : 'Archivar'}</button>
      <button class="conv-menu-item" data-conv-action="pin">${conv.pinned ? 'Desfijar' : 'Fijar'}</button>
      ${muted ? '<button class="conv-menu-item" data-conv-action="unmute">Quitar silencio</button>' : ''}
      <button class="conv-menu-item" data-conv-action="mute-8h">Silenciar 8 horas</button>
      <button class="conv-menu-item" data-conv-action="mute-1w">Silenciar 1 semana</button>
      <button class="conv-menu-item" data-conv-action="mute-forever">Silenciar siempre</button>
      <button class="conv-menu-item" data-conv-action="unread">${conv.unread_marked ? 'Quitar marca de no leído' : 'Marcar como no leído'}</button>
      <button class="conv-menu-item" data-conv-action="clear">Vaciar chat</button>
      <button class="conv-menu-item danger" data-conv-action="delete">Eliminar chat</button>
      <button class="conv-menu-item" data-conv-action="cancel">Cancelar</button>
    </div>`;
  if (typeof overlay.querySelectorAll === 'function') {
    overlay.querySelectorAll('.conv-menu-item').forEach(btn => {
      btn.addEventListener('click', () => applyConversationMenuAction(btn.dataset.convAction));
    });
  }
}

async function updateConversationStateUI(conversationId, patch) {
  if (!window.conduitAPI || typeof window.conduitAPI.updateConversationState !== 'function') return;
  const res = await window.conduitAPI.updateConversationState(conversationId, patch);
  const updated = res && res.conversation ? res.conversation : null;
  const conv = state.conversations.find(c => c.id === conversationId);
  if (conv && updated) {
    conv.archived = !!updated.archived;
    conv.muted_until_unix = Number(updated.muted_until_unix || 0);
    conv.pinned = !!updated.pinned;
    conv.unread_marked = !!updated.unread_marked;
    conv.disappearing_ttl_seconds = Number(updated.disappearing_ttl_seconds || 0);
  } else if (conv) {
    Object.assign(conv, patch);
  }
  state.lastConversationsHash = '';
  renderConversations();
}

async function applyConversationMenuAction(action) {
  const conversationId = state.conversationMenu.conversationId;
  if (!conversationId) return;
  const conv = state.conversations.find(c => c.id === conversationId);
  try {
    if (action === 'cancel') {
      closeConversationMenu();
      return;
    }
    if (action === 'archive') await updateConversationStateUI(conversationId, { archived: !(conv && conv.archived) });
    else if (action === 'pin') await updateConversationStateUI(conversationId, { pinned: !(conv && conv.pinned) });
    else if (action === 'unmute') await updateConversationStateUI(conversationId, { muted_until_unix: 0 });
    else if (action === 'mute-8h') await updateConversationStateUI(conversationId, { muted_until_unix: Math.floor(Date.now() / 1000) + 8 * 3600 });
    else if (action === 'mute-1w') await updateConversationStateUI(conversationId, { muted_until_unix: Math.floor(Date.now() / 1000) + 7 * 86400 });
    else if (action === 'mute-forever') await updateConversationStateUI(conversationId, { muted_until_unix: -1 });
    else if (action === 'unread') await updateConversationStateUI(conversationId, { unread_marked: !(conv && conv.unread_marked) });
    else if (action === 'clear') {
      if (window.conduitAPI && typeof window.conduitAPI.clearConversation === 'function') {
        await window.conduitAPI.clearConversation(conversationId, false);
        if (state.messageCache) state.messageCache.delete(conversationId);
        state.lastConversationsHash = '';
        renderConversations();
      }
    } else if (action === 'delete') {
      if (window.conduitAPI && typeof window.conduitAPI.deleteConversation === 'function') {
        await window.conduitAPI.deleteConversation(conversationId);
        state.conversations = state.conversations.filter(c => c.id !== conversationId);
        if (state.messageCache) state.messageCache.delete(conversationId);
        if (state.activeConversationId === conversationId) state.activeConversationId = null;
        state.lastConversationsHash = '';
        renderConversations();
      }
    }
    closeConversationMenu();
  } catch (err) {
    if (typeof showConnectionBanner === 'function') {
      showConnectionBanner(`No se pudo actualizar el chat: ${err.message || err}`);
    }
  }
}

// Búsqueda dentro del chat (Ctrl+F): filtra los mensajes en caché del chat activo.
function openInChatSearch() {
  if (!state.activeConversationId) return;
  state.inChatSearch.open = true;
  renderInChatSearchBar();
  const input = document.getElementById('in-chat-search-input');
  if (input && typeof input.focus === 'function') input.focus();
  if (state.inChatSearch.query) runInChatSearch(state.inChatSearch.query);
}

function closeInChatSearch() {
  state.inChatSearch = { open: false, query: '', matches: [], index: 0 };
  renderInChatSearchBar();
  clearInChatSearchHighlights();
}

function renderInChatSearchBar() {
  const bar = document.getElementById('in-chat-search-bar');
  if (!bar) return;
  if (!state.inChatSearch.open) {
    bar.innerHTML = '';
    if (bar.classList) bar.classList.add('hidden');
    return;
  }
  if (bar.classList) bar.classList.remove('hidden');
  const s = state.inChatSearch;
  const counter = s.matches.length > 0 ? `${s.index + 1}/${s.matches.length}` : '0/0';
  bar.innerHTML = `
    <input type="text" id="in-chat-search-input" class="in-chat-search-input" placeholder="Buscar en este chat..." value="${escapeHTML(s.query || '')}" />
    <span class="in-chat-search-counter" id="in-chat-search-counter">${counter}</span>
    <button class="icon-btn-sm" id="in-chat-search-prev" title="Anterior">▲</button>
    <button class="icon-btn-sm" id="in-chat-search-next" title="Siguiente">▼</button>
    <button class="icon-btn-sm" id="in-chat-search-close" title="Cerrar">✕</button>`;
  const input = document.getElementById('in-chat-search-input');
  if (input && typeof input.addEventListener === 'function') {
    input.addEventListener('input', () => runInChatSearch(input.value));
  }
  const prev = document.getElementById('in-chat-search-prev');
  const next = document.getElementById('in-chat-search-next');
  const closeBtn = document.getElementById('in-chat-search-close');
  if (prev) prev.addEventListener('click', () => stepInChatSearch(-1));
  if (next) next.addEventListener('click', () => stepInChatSearch(1));
  if (closeBtn) closeBtn.addEventListener('click', closeInChatSearch);
}

function runInChatSearch(query) {
  const q = String(query || '');
  state.inChatSearch.query = q;
  const cached = state.messageCache && state.messageCache.get(state.activeConversationId);
  const messages = (cached && cached.messages) || [];
  const needle = q.trim().toLowerCase();
  state.inChatSearch.matches = needle
    ? messages.filter(m => String(m.body || '').toLowerCase().includes(needle)).map(m => m.id)
    : [];
  state.inChatSearch.index = 0;
  applyInChatSearchHighlights();
  updateInChatSearchCounter();
}

// Actualiza sólo el contador: re-renderizar la barra completa destruiría el
// input y se perdería el foco mientras el usuario escribe.
function updateInChatSearchCounter() {
  const s = state.inChatSearch;
  const counter = s.matches.length > 0 ? `${s.index + 1}/${s.matches.length}` : '0/0';
  const counterEl = document.getElementById('in-chat-search-counter');
  if (counterEl) {
    counterEl.textContent = counter;
  }
  return counter;
}

function applyInChatSearchHighlights() {
  if (!el.messagesContainer || typeof el.messagesContainer.querySelectorAll !== 'function') return;
  const matchSet = new Set(state.inChatSearch.matches);
  el.messagesContainer.querySelectorAll('.message-row').forEach(row => {
    if (!row || !row.classList) return;
    const msgId = row.dataset ? row.dataset.msgId : '';
    row.classList.toggle('in-chat-search-match', matchSet.has(msgId));
  });
}

function clearInChatSearchHighlights() {
  if (!el.messagesContainer || typeof el.messagesContainer.querySelectorAll !== 'function') return;
  el.messagesContainer.querySelectorAll('.in-chat-search-match').forEach(row => {
    if (row && row.classList) row.classList.remove('in-chat-search-match');
  });
}

function stepInChatSearch(delta) {
  const s = state.inChatSearch;
  if (!s.matches.length) return;
  s.index = (s.index + delta + s.matches.length) % s.matches.length;
  applyInChatSearchHighlights();
  updateInChatSearchCounter();
  const targetId = s.matches[s.index];
  if (el.messagesContainer && typeof el.messagesContainer.querySelector === 'function') {
    const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${cssEscapeId(targetId)}"]`);
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center' });
    }
  }
}

// Atajos de teclado: Ctrl+K (buscar), Ctrl+1..9 (ir a chat) y Alt+↑/↓ (chat anterior/siguiente).
function visibleConversationsForShortcuts() {
  const filtered = applyQuickFiltersAndFolder(state.conversations)
    .filter(c => state.activeFilter === 'all' || providerKindOf(c) === state.activeFilter)
    .filter(c => !state.activeAccountId || conversationAccountId(c) === state.activeAccountId);
  return filtered.sort((a, b) => (b.last_message_at_unix || 0) - (a.last_message_at_unix || 0));
}

function cycleConversationShortcut(delta) {
  const list = visibleConversationsForShortcuts();
  if (list.length === 0) return false;
  const currentIndex = list.findIndex(c => c.id === state.activeConversationId);
  const mod = chatOrgModule();
  const nextIndex = mod ? mod.nextShortcutIndex(list.length, currentIndex, delta) : (currentIndex < 0 ? 0 : (currentIndex + delta + list.length) % list.length);
  const target = list[nextIndex];
  if (!target) return false;
  selectConversation(target.id);
  return true;
}

function renderConversations() {
  let list = [...state.conversations];

  // 1. ORDEN: Desde el último en tener un cambio (más reciente) a los cambios más viejos
  list.sort((a, b) => (b.last_message_at_unix || 0) - (a.last_message_at_unix || 0));
  updateUnreadBadge();

  if (state.activeFilter !== 'all') {
    list = list.filter(c => providerKindOf(c) === state.activeFilter);
  }
  if (state.activeAccountId) {
    list = list.filter(c => conversationAccountId(c) === state.activeAccountId);
  }
  // Fase 3: filtros rápidos (no leídos/fijados/archivados) y carpeta activa.
  list = applyQuickFiltersAndFolder(list);

  // Comprobar si hubo cambios reales en orden, previews, títulos o unread_counts antes de tocar el DOM
  const currentHash = list.map(c => `${c.id}:${c.title}:${c.contact_phone || ''}:${c.last_message_at_unix}:${c.unread_count}:${c.last_message_preview}:${c.left_at_unix || 0}:${c.archived ? 1 : 0}:${c.pinned ? 1 : 0}:${c.muted_until_unix || 0}:${c.unread_marked ? 1 : 0}`).join('|') + `|filter:${state.activeFilter}|acct:${state.activeAccountId}|srv:${state.activeServerId}|active:${state.activeConversationId}|quick:${state.quickFilter}|folder:${state.activeFolderId || ''}`;
  if (currentHash === state.lastConversationsHash) {
    return; // Nada ha cambiado, evitamos reescribir el DOM para que no haya micro-congelamientos
  }
  state.lastConversationsHash = currentHash;

  renderQuickFilterBar();
  renderFoldersBar();

  // 2. Modo drill-down: dentro de un servidor/supergrupo se listan sus canales (estilo Telegram)
  if (state.activeServerId) {
    const servers = buildServerGroups(list);
    const server = servers.get(state.activeServerId);
    if (server) {
      renderServerChannelsView(server);
      return;
    }
    // El servidor ya no existe (cuenta desconectada o sin canales): volver a la lista unificada
    state.activeServerId = null;
  }

  updateServerNavHeader(null);

  if (list.length === 0) {
    el.conversationList.innerHTML = `<div class="loading-state">No hay conversaciones activas.</div>`;
    return;
  }

  el.conversationList.innerHTML = '';

  // 3. Estructurar jerarquía estilo Telegram / Discord
  // Los servidores o supergrupos agrupan sus canales secundarios y se abren con drill-down
  const serverGroups = buildServerGroups(list);
  const groupedIds = groupedConversationIds(serverGroups);

  // Combinar servidores y chats individuales, ordenados globalmente por actividad reciente
  const unifiedTimeline = [
    ...Array.from(serverGroups.values()).map(g => ({ isServerContainer: true, lastActivity: g.lastActivity, server: g })),
    ...list
      .filter(conv => !groupedIds.has(conv.id))
      .map(conv => ({ isServerContainer: false, lastActivity: conv.last_message_at_unix || 0, conv }))
  ];

  unifiedTimeline.sort((a, b) => b.lastActivity - a.lastActivity);

  unifiedTimeline.forEach(item => {
    if (item.isServerContainer) {
      renderServerContainer(item.server);
    } else {
      // Chat directo o grupo standalone (WhatsApp, DM Telegram, DM Discord)
      renderChannelItem(item.conv, false);
    }
  });
}

// Devuelve el identificador del servidor/supergrupo que contiene la conversación ('' si es individual).
function conversationServerId(conv) {
  if (conv.server_id) return conv.server_id;
  if (conv.is_group && conv.parent_channel_id) return conv.parent_channel_id;
  return '';
}

// Agrupa las conversaciones de servidores por su contenedor.
//
// Un contenedor solo tiene sentido si agrupa varios canales: un grupo de
// Telegram con un único canal se muestra como chat directo, sin segunda ventana.
function buildServerGroups(list) {
  const groups = new Map();
  list.forEach(conv => {
    const serverId = conversationServerId(conv);
    if (!serverId) return;

    if (!groups.has(serverId)) {
      groups.set(serverId, {
        id: serverId,
        name: conv.server_name || conv.title,
        provider: providerKindOf(conv),
        avatarUrl: conv.avatar_url || '',
        lastActivity: 0,
        unreadCount: 0,
        channels: []
      });
    }

    const group = groups.get(serverId);
    const provider = providerKindOf(conv);
    const isRootServerConv = conv.id === `${provider}:${serverId}` || conv.id === serverId;

    if (!isRootServerConv) {
      group.channels.push(conv);
    }
    group.unreadCount += (conv.unread_count || 0);
    if (!group.avatarUrl && conv.avatar_url) group.avatarUrl = conv.avatar_url;
    if ((conv.last_message_at_unix || 0) > group.lastActivity) {
      group.lastActivity = conv.last_message_at_unix || 0;
    }
  });

  for (const [id, group] of groups) {
    if (group.channels.length < 2) {
      groups.delete(id);
    }
  }
  return groups;
}

// IDs de las conversaciones que quedaron agrupadas dentro de un contenedor.
function groupedConversationIds(groups) {
  const ids = new Set();
  groups.forEach(group => {
    group.channels.forEach(conv => ids.add(conv.id));
  });
  return ids;
}

// ================= REGISTRO DE PROVEEDORES =================
// Todo lo específico de un proveedor (nombre, ícono, color, campos de credenciales, copy del QR)
// sale de los manifiestos de los plugins instalados. La tabla de abajo es el ÚNICO lugar con
// valores por defecto para los proveedores oficiales y solo se usa cuando no hay manifiestos
// (daemon sin conexión o pruebas); un manifiesto con el mismo id la reemplaza.
const GENERIC_PROVIDER_ICON = 'fa-solid fa-plug';
const OFFICIAL_PROVIDER_FALLBACKS = [
  {
    id: 'whatsapp', provider: 'PROVIDER_WHATSAPP', number: 1, name: 'WhatsApp',
    description: 'Multi-Device / QR', icon: 'fa-brands fa-whatsapp',
    credentialsHint: 'WhatsApp se vincula escaneando el código QR; usa el identificador para nombrar el dispositivo.',
    credentialFields: [],
  },
  {
    id: 'telegram', provider: 'PROVIDER_TELEGRAM', number: 2, name: 'Telegram',
    description: 'MTProto / QR', icon: 'fa-brands fa-telegram',
    qrInstructions: 'Ajustes → Dispositivos → Vincular desktop',
    credentialsHint: 'Telegram se vincula escaneando un QR: solo necesitas api_id y api_hash de my.telegram.org. La contraseña de nube solo hace falta si tu cuenta tiene 2FA.',
    credentialFields: [
      { key: 'api_id', label: 'api_id', kind: 'CREDENTIAL_FIELD_KIND_NUMBER', required: true, placeholder: '1234567', help: 'https://my.telegram.org/apps' },
      { key: 'api_hash', label: 'api_hash', kind: 'CREDENTIAL_FIELD_KIND_SECRET', required: true, placeholder: '0123456789abcdef', help: 'https://my.telegram.org/apps' },
      { key: 'password', label: 'Contraseña de nube (2FA, opcional)', kind: 'CREDENTIAL_FIELD_KIND_SECRET', required: false, placeholder: 'Solo si tu cuenta tiene 2FA', help: '' },
    ],
  },
  {
    id: 'discord', provider: 'PROVIDER_DISCORD', number: 3, name: 'Discord',
    description: 'Gateway / Bot / User', icon: 'fa-brands fa-discord',
    credentialsHint: 'Discord real necesita un bot token del portal de desarrolladores o, como alternativa, un user token.',
    credentialFields: [
      { key: 'bot_token', label: 'Bot token', kind: 'CREDENTIAL_FIELD_KIND_SECRET', required: false, placeholder: 'Bot token del portal de desarrolladores', help: '' },
      { key: 'user_token', label: 'User token (alternativo)', kind: 'CREDENTIAL_FIELD_KIND_SECRET', required: false, placeholder: 'Token de usuario', help: '' },
    ],
  },
];

// Proveedores construidos desde los manifiestos instalados (se reconstruye en cada loadPlugins).
let providerManifests = [];

function safeProviderId(id) {
  return String(id == null ? '' : id).toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function capitalizeName(text) {
  const t = String(text || '');
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

// Normaliza un manifiesto (o una entrada de la tabla por defecto) a la forma que usa la UI.
function makeProviderInfo(src) {
  const id = safeProviderId(src.id);
  const color = /^#[0-9a-fA-F]{3,8}$/.test(src.color || '') ? src.color : '';
  const icon = /^[\w\- ]+$/.test(src.icon || '') ? src.icon : GENERIC_PROVIDER_ICON;
  return {
    id,
    kind: id,
    provider: src.provider || '',
    number: src.number || 0,
    name: src.name || capitalizeName(id),
    description: src.description || '',
    icon,
    color,
    badge: `badge-${id}`,
    badgeStyle: color ? `background-color:${color};` : '',
    qrInstructions: src.qrInstructions || '',
    credentialsHint: src.credentialsHint || '',
    credentialFields: src.credentialFields || [],
    version: src.version || '',
    enabled: src.enabled !== false,
    fromManifest: !!src.fromManifest,
  };
}

function providerFromManifest(manifest, pluginInfo) {
  return makeProviderInfo({
    id: manifest.id,
    provider: manifest.provider,
    name: manifest.display_name || manifest.id,
    description: manifest.description,
    icon: manifest.icon,
    color: manifest.color,
    qrInstructions: manifest.qr_instructions,
    credentialsHint: manifest.credentials_hint,
    credentialFields: manifest.credential_fields,
    version: manifest.version,
    enabled: pluginInfo ? pluginInfo.is_enabled !== false : true,
    fromManifest: true,
  });
}

function rebuildProviderRegistry(plugins) {
  providerManifests = (plugins || [])
    .filter(p => p && p.manifest && p.manifest.id && p.is_installed !== false)
    .map(p => providerFromManifest(p.manifest, p));
}

// Manifiestos primero; los oficiales de la tabla solo completan los ids sin manifiesto.
function allKnownProviders() {
  const fallbacks = OFFICIAL_PROVIDER_FALLBACKS
    .filter(f => !providerManifests.some(m => m.id === f.id))
    .map(makeProviderInfo);
  return providerManifests.concat(fallbacks);
}

function defaultProvider() {
  return allKnownProviders().find(p => p.id === 'whatsapp') || makeProviderInfo(OFFICIAL_PROVIDER_FALLBACKS[0]);
}

function getProviderByManifestId(id) {
  const key = safeProviderId(id);
  return allKnownProviders().find(p => p.id === key) || null;
}

// Acepta el nombre del enum ('PROVIDER_TELEGRAM'), su número (solo para los oficiales, cuando
// no hay manifiesto) o el id del plugin ('telegram'). Un valor desconocido recibe un fallback
// genérico derivado del nombre del enum; un valor vacío cae en el proveedor por defecto.
function getProviderByEnum(value) {
  if (value == null || value === '' || value === 0 || value === '0') return defaultProvider();
  const known = allKnownProviders();
  let enumName = String(value).trim();
  if (/^\d+$/.test(enumName)) {
    const fb = OFFICIAL_PROVIDER_FALLBACKS.find(f => f.number === Number(enumName));
    if (!fb) return makeProviderInfo({ id: `provider-${enumName}`, name: `Proveedor ${enumName}`, provider: enumName });
    enumName = fb.provider;
  }
  const upper = enumName.toUpperCase();
  const byEnum = known.find(p => p.provider && p.provider.toUpperCase() === upper);
  if (byEnum) return byEnum;
  const byId = known.find(p => p.id === safeProviderId(enumName));
  if (byId) return byId;
  const derived = enumName.replace(/^PROVIDER_/i, '');
  return makeProviderInfo({ id: derived, provider: enumName, name: capitalizeName(derived.toLowerCase()) });
}

// Proveedor dueño de una conversación según el prefijo '<id>:' de su ID.
function getProviderByConversationId(convId) {
  const id = String(convId || '');
  return allKnownProviders().find(p => id.startsWith(`${p.id}:`)) || null;
}

// Pista adicional: el nombre del servidor menciona al proveedor (p. ej. "Telegram").
function getProviderByServerName(serverName) {
  const name = String(serverName || '');
  if (!name) return null;
  return allKnownProviders().find(p => p.name && name.includes(p.name)) || null;
}

function providerBadgeStyleAttr(info) {
  return info && info.badgeStyle ? ` style="${info.badgeStyle}"` : '';
}

// Proveedor de una conversación según el prefijo de su ID (<id>:) o el que resolvió el core.
function providerKindOf(conv) {
  // El core ya resuelve el proveedor del canal activo. Sin ese dato, un chat
  // directo (id de contacto, UUID) caía siempre en WhatsApp.
  if (conv && conv.provider) return getProviderByEnum(conv.provider).id;
  const hit = getProviderByConversationId((conv && conv.id) || '') || getProviderByServerName(conv && conv.server_name);
  return hit ? hit.id : defaultProvider().id;
}

// Información de visualización de una conversación (nombre, badge, ícono, color).
function providerInfoForConversation(conv) {
  return getProviderByManifestId(providerKindOf(conv)) || getProviderByEnum(conv && conv.provider);
}

// Prefijo del título según el tipo de canal (semántica de channel_type, no del proveedor).
function channelTypePrefix(kind, conv) {
  if (kind === 'telegram') {
    if (conv.channel_type === 'announcement') return '📢 ';
    if (conv.channel_type === 'forum') return '💬 ';
    return '';
  }
  if (kind === 'discord') {
    if (conv.channel_type === 'voice') return '🔊 ';
    if (conv.channel_type === 'text') return '# ';
    return '';
  }
  return conv.is_group ? '👥 ' : '';
}

// Convierte un identificador de categoría (cat-text-channels) en una etiqueta legible.
function humanizeCategory(key) {
  return key
    .replace(/^cat[-_]?/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .toUpperCase() || 'CANALES';
}

// Cabecera superior con botón de volver cuando estamos dentro de un servidor.
function updateServerNavHeader(server) {
  if (!el.serverNavHeader) return;

  if (!server) {
    el.serverNavHeader.classList.add('hidden');
    if (el.chatFiltersContainer) el.chatFiltersContainer.classList.remove('hidden');
    return;
  }

  el.serverNavHeader.classList.remove('hidden');
  if (el.chatFiltersContainer) el.chatFiltersContainer.classList.add('hidden');
  if (el.serverNavTitle) el.serverNavTitle.textContent = server.name || 'Servidor';
  if (el.serverNavCount) {
    const total = server.channels.length;
    el.serverNavCount.textContent = `${total} ${total === 1 ? 'canal' : 'canales'}`;
  }
}

// Fila raíz de un servidor/supergrupo: al hacer clic se entra a su lista de canales.
function renderServerContainer(server) {
  const item = document.createElement('div');
  item.className = `conversation-item is-group-parent ${state.activeServerId === server.id ? 'active' : ''}`;
  item.dataset.serverId = server.id;

  const timeStr = server.lastActivity
    ? new Date(server.lastActivity * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';

  const serverProvider = getProviderByManifestId(server.provider) || getProviderByEnum(server.provider);
  const serverIcon = serverProvider.icon;
  const serverColor = serverProvider.color || `var(--accent-${serverProvider.id}, #5865F2)`;

  const avatarContent = server.avatarUrl
    ? getAvatarHTML(server.avatarUrl, server.name || 'Servidor', '')
    : `<i class="${serverIcon}"></i>`;

  item.innerHTML = `
    <div class="conv-avatar" style="background:${serverColor};">
      ${avatarContent}
    </div>
    <div class="conv-content">
      <div class="conv-header-row">
        <div class="conv-title" style="color:var(--text-main);">
          <i class="fa-solid fa-chevron-right topic-chevron"></i>
          ${escapeHTML(server.name || 'Servidor')}
        </div>
        <div class="conv-time">${timeStr}</div>
      </div>
      <div class="conv-preview-row">
        <div class="conv-snippet">${server.channels.length} ${server.channels.length === 1 ? 'canal' : 'canales'}</div>
        ${server.unreadCount > 0 ? `<div class="unread-pill">${server.unreadCount}</div>` : ''}
      </div>
    </div>
  `;

  item.onclick = () => openServer(server.id);
  el.conversationList.appendChild(item);
}

// Vista interna del servidor: lista de canales agrupados por categoría.
function renderServerChannelsView(server) {
  updateServerNavHeader(server);
  el.conversationList.innerHTML = '';

  if (!server.channels || server.channels.length === 0) {
    el.conversationList.innerHTML = `<div class="loading-state">Este servidor no tiene canales disponibles.</div>`;
    return;
  }

  // Agrupar por categoría (parent_channel_id). La categoría idéntica al servidor no genera cabecera.
  const categories = new Map();
  server.channels.forEach(channel => {
    const key = channel.parent_channel_id && channel.parent_channel_id !== server.id
      ? channel.parent_channel_id
      : '__nocat__';
    if (!categories.has(key)) {
      categories.set(key, { key, channels: [] });
    }
    categories.get(key).channels.push(channel);
  });

  // El servidor dicta el orden: se usa la posición que publicó al sincronizar los canales.
  const positionOf = channel => (typeof channel.position === 'number' ? channel.position : 0);
  const hasServerOrder = server.channels.some(channel => positionOf(channel) > 0);

  const sortedKeys = Array.from(categories.keys()).sort((a, b) => {
    if (a === '__nocat__') return -1;
    if (b === '__nocat__') return 1;
    if (hasServerOrder) {
      const posA = Math.min(...categories.get(a).channels.map(positionOf));
      const posB = Math.min(...categories.get(b).channels.map(positionOf));
      if (posA !== posB) return posA - posB;
    }
    return humanizeCategory(a).localeCompare(humanizeCategory(b));
  });

  sortedKeys.forEach(key => {
    const category = categories.get(key);
    if (key !== '__nocat__') {
      const header = document.createElement('div');
      header.className = 'category-header';
      header.innerHTML = `<i class="fa-solid fa-folder-tree"></i> ${escapeHTML(humanizeCategory(key))}`;
      el.conversationList.appendChild(header);
    }
    category.channels
      .slice()
      .sort((a, b) => {
        if (hasServerOrder) {
          const posA = positionOf(a);
          const posB = positionOf(b);
          if (posA !== posB) return posA - posB;
        }
        return (b.last_message_at_unix || 0) - (a.last_message_at_unix || 0);
      })
      .forEach(channel => renderChannelItem(channel, false));
  });
}

// Entrar a un servidor/supergrupo (drill-down).
function openServer(serverId) {
  if (!serverId) return;
  state.activeServerId = serverId;
  state.lastConversationsHash = '';
  renderConversations();
}

// Volver a la lista unificada de chats.
function closeServer() {
  if (!state.activeServerId) return;
  state.activeServerId = null;
  state.lastConversationsHash = '';
  renderConversations();
}

function isLegibleName(name) {
  return /[\p{L}\p{N}]/u.test(String(name || ''));
}

function formatConversationTitle(conv) {
  if (!conv) return 'Conversación';
  const raw = (conv.title || '').trim();
  if (isLegibleName(raw)) return raw;
  const phone = (conv.contact_phone || '').trim();
  if (phone) {
    return raw ? `${raw} (${phone})` : phone;
  }
  return raw || 'Conversación';
}

function renderMessageStatusIcon(status, errorMsg) {
  const s = String(status || 'sent').toLowerCase();
  if (s === 'pending') {
    return `<i class="fa-regular fa-clock msg-status-icon msg-status-pending" data-msg-status="pending" title="Pendiente de envío"></i>`;
  }
  if (s === 'sent') {
    return `<i class="fa-solid fa-check msg-status-icon msg-status-sent" data-msg-status="sent" title="Enviado"></i>`;
  }
  if (s === 'delivered') {
    return `<i class="fa-solid fa-check-double msg-status-icon msg-status-delivered" data-msg-status="delivered" title="Recibido"></i>`;
  }
  if (s === 'read') {
    return `<i class="fa-solid fa-check-double msg-status-icon msg-status-read" data-msg-status="read" title="Leído"></i>`;
  }
  if (s === 'failed') {
    const tip = errorMsg ? `No enviado: ${errorMsg}` : 'No enviado';
    return `<i class="fa-solid fa-circle-exclamation msg-status-icon msg-status-failed" data-msg-status="failed" title="${escapeHTML(tip)}"></i><span class="msg-status-failed-label">No enviado</span>`;
  }
  return `<i class="fa-solid fa-check msg-status-icon msg-status-sent" data-msg-status="sent" title="Enviado"></i>`;
}

function showConnectionBanner(message) {
  const banner = document.getElementById('connection-status-banner');
  const text = document.getElementById('connection-status-text');
  if (!banner || !text) return;
  text.textContent = message;
  banner.classList.remove('hidden');
}

function hideConnectionBanner() {
  const banner = document.getElementById('connection-status-banner');
  if (banner) banner.classList.add('hidden');
}

function updateMessageBubbleStatus(msgId, newStatus, errorMsg) {
  if (!msgId || !el.messagesContainer) return;
  const row = el.messagesContainer.querySelector(`[data-msg-id="${msgId}"]`);
  const meta = row && row.querySelector('.msg-meta');
  if (meta && typeof meta.insertAdjacentHTML === 'function') {
    meta.querySelectorAll('.msg-status-icon, .msg-status-failed-label').forEach(node => node.remove());
    meta.insertAdjacentHTML('beforeend', renderMessageStatusIcon(newStatus, errorMsg));
    return;
  }
  scheduleActiveConversationRender();
}

function renderChannelItem(conv, isSubchannel) {
  const item = document.createElement('div');
  // S4: un grupo abandonado sigue en la lista, marcado como salido y con su historial.
  const left = isConversationLeft(conv);
  const muted = isConversationMuted(conv);
  const statusClasses = `${conv.archived ? 'is-archived' : ''} ${conv.pinned ? 'is-pinned' : ''} ${muted ? 'is-muted' : ''}`.trim();
  item.className = `conversation-item ${isSubchannel ? 'is-subchannel' : ''} ${left ? 'conversation-left' : ''} ${statusClasses} ${conv.id === state.activeConversationId ? 'active' : ''}`.trim();
  item.dataset.convId = conv.id;
  item.onclick = () => selectConversation(conv.id);
  item.oncontextmenu = (evt) => openConversationMenu(conv.id, evt);

  const initial = (conv.title || 'C').charAt(0).toUpperCase();
  const timeStr = formatClockTime(conv.last_message_at_unix);

  const provInfo = providerInfoForConversation(conv);
  const provBadge = provInfo.badge;
  const provIcon = provInfo.icon;
  const provStyle = providerBadgeStyleAttr(provInfo);
  const channelPrefix = channelTypePrefix(provInfo.id, conv);

  const displayTitle = formatConversationTitle(conv);
  const fallbackIcon = conv.channel_type === 'voice' ? '🔊' : (conv.channel_type === 'text' ? '#' : '');
  const avatarContent = getAvatarHTML(conv.avatar_url, displayTitle, fallbackIcon);

  item.innerHTML = `
    <div class="conv-avatar">
      ${avatarContent}
      <div class="conv-badge-provider ${provBadge}"${provStyle}><i class="${provIcon}"></i></div>
    </div>
    <div class="conv-content">
      <div class="conv-header-row">
        <div class="conv-title">${conv.pinned ? '<span class="conv-pin-indicator" title="Fijado">📌</span> ' : ''}${muted ? '<span class="conv-mute-indicator" title="Silenciado">🔕</span> ' : ''}${channelPrefix}${escapeHTML(displayTitle)}</div>
        <div class="conv-time">${timeStr}</div>
        <button type="button" class="conv-more-btn" title="Acciones del chat" aria-label="Acciones del chat">⋯</button>
      </div>
      <div class="conv-preview-row">
        <div class="conv-snippet">${escapeHTML(conv.last_message_preview || 'Sin mensajes aún')}</div>
        ${conv.archived ? '<span class="conv-archived-badge" title="Archivado">Archivado</span>' : ''}
        ${left ? '<span class="conv-left-badge" title="Saliste de este grupo">Salido</span>' : ''}
        ${conv.unread_marked && !(conv.unread_count > 0) ? '<span class="conv-unread-marked" title="Marcado como no leído">●</span>' : ''}
        ${conv.unread_count > 0 ? `<div class="unread-pill">${conv.unread_count}</div>` : ''}
      </div>
    </div>
  `;
  const moreBtn = typeof item.querySelector === 'function' ? item.querySelector('.conv-more-btn') : null;
  if (moreBtn && typeof moreBtn.addEventListener === 'function') {
    moreBtn.addEventListener('click', (evt) => {
      if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
      openConversationMenu(conv.id, evt);
    });
  }
  el.conversationList.appendChild(item);
}

function showLoadingBar() {
  if (el.chatProgressBar) el.chatProgressBar.classList.remove('hidden');
}

function hideLoadingBar() {
  if (el.chatProgressBar) el.chatProgressBar.classList.add('hidden');
}

// Estado para controlar la paginación infinita y botón de scroll
let isLoadingOlderMessages = false;
let hasReachedOldestMessage = false;
let unreadBelowCount = 0;

function isNearBottom(threshold = 120) {
  if (!el.messagesContainer) return true;
  const distance = el.messagesContainer.scrollHeight - el.messagesContainer.scrollTop - el.messagesContainer.clientHeight;
  return distance <= threshold;
}

function updateScrollBottomButton() {
  if (!el.btnScrollBottom) return;
  const atBottom = isNearBottom(120);

  if (atBottom) {
    el.btnScrollBottom.classList.add('hidden');
    unreadBelowCount = 0;
    if (el.scrollBottomBadge) {
      el.scrollBottomBadge.classList.add('hidden');
      el.scrollBottomBadge.textContent = '0';
    }
  } else {
    el.btnScrollBottom.classList.remove('hidden');
    if (el.scrollBottomBadge) {
      if (unreadBelowCount > 0) {
        el.scrollBottomBadge.textContent = unreadBelowCount > 99 ? '99+' : unreadBelowCount;
        el.scrollBottomBadge.classList.remove('hidden');
      } else {
        el.scrollBottomBadge.classList.add('hidden');
      }
    }
  }
}

// Indica si el usuario está viendo la app: ventana con foco y documento visible.
// Defensivo: si las APIs no existen se asume que sí la está viendo.
function isUserViewingApp() {
  try {
    if (typeof document === 'undefined') return true;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    if (document.visibilityState === 'hidden') return false;
  } catch (e) {
    return true;
  }
  return true;
}

// Marcar como leídos los mensajes de la conversación activa en memoria y conduitd
function markActiveConversationAsRead(convId) {
  if (!convId) return;
  
  // 1. Limpiar estado local del contador de la conversación
  const conv = state.conversations.find(c => c.id === convId);
  if (conv) {
    conv.unread_count = 0;
  }
  updateActiveConversationVisual();

  // 2. Notificar a conduitd para marcar mensajes como 'read' en SQLite y en la plataforma remota (WhatsApp / Telegram)
  if (window.conduitAPI.markConversationRead) {
    window.conduitAPI.markConversationRead(convId).catch(() => {});
  } else {
    window.conduitAPI.getMessages(convId, 1, '').catch(() => {});
  }
}

// Determina el nombre, badge y clase del proveedor de un canal de contacto
function providerInfoForChannel(channel) {
  const info = channel ? getProviderByEnum(channel.provider) : defaultProvider();
  return { kind: info.id, name: info.name, badge: info.badge, badgeStyle: info.badgeStyle, icon: info.icon, color: info.color };
}

// Determina el proveedor de un mensaje, respetando el canal por el que entró o salió
function providerInfoForMessage(msg, currentConv) {
  if (msg && msg.channel_id && state.contacts) {
    for (const c of state.contacts) {
      if (c.channels) {
        const found = c.channels.find(ch => ch.id === msg.channel_id);
        if (found) {
          return providerInfoForChannel(found);
        }
      }
    }
  }

  const cId = (msg && msg.conversation_id) || (currentConv ? currentConv.id : '');
  const hinted = getProviderByConversationId(cId) || getProviderByServerName(currentConv && currentConv.server_name);
  if (hinted) return providerInfoForChannel({ provider: hinted.id });

  if (currentConv && state.contacts) {
    const contact = state.contacts.find(c => c.id === currentConv.contact_id || c.id === currentConv.id);
    if (contact && contact.channels && contact.channels.length === 1) {
      return providerInfoForChannel(contact.channels[0]);
    }
  }

  return providerInfoForChannel(null);
}

// Actualiza el dropdown de canales en el compositor según el contacto activo
function updateChannelSelector(conv) {
  if (!el.channelSelect) return;

  const wrapper = el.channelSelectorWrapper || document.getElementById('channel-selector-wrapper');
  if (!conv) {
    if (wrapper) wrapper.style.display = 'none';
    el.channelSelect.innerHTML = '';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'Automático (último usado)';
    el.channelSelect.appendChild(defOpt);
    el.channelSelect.value = '';
    return;
  }

  const contact = (state.contacts || []).find(c => c.id === conv.contact_id || c.id === conv.id);
  const channels = (contact && Array.isArray(contact.channels)) ? contact.channels : [];

  if (channels.length <= 1) {
    if (wrapper) wrapper.style.display = 'none';
    el.channelSelect.innerHTML = '';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'Automático';
    el.channelSelect.appendChild(defOpt);
    el.channelSelect.value = '';
    return;
  }

  if (wrapper) wrapper.style.display = '';

  const activeId = conv.active_channel_id || '';
  el.channelSelect.innerHTML = '';

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = 'Automático (último usado)';
  el.channelSelect.appendChild(defaultOption);

  for (const ch of channels) {
    const info = providerInfoForChannel(ch);
    const handleText = ch.handle || ch.remote_id || ch.id;
    const isLastUsed = ch.id === activeId ? ' (activo)' : '';
    const opt = document.createElement('option');
    opt.value = ch.id;
    opt.textContent = `${info.name} · ${handleText}${isLastUsed}`;
    el.channelSelect.appendChild(opt);
  }

  el.channelSelect.value = '';
}

// Seleccionar conversación y cargar mensajes
async function selectConversation(convId) {
  if (state.activeConversationId === convId && el.messagesContainer.querySelector('.message-bubble')) {
    return; // Ya está seleccionada y renderizada
  }

  state.activeConversationId = convId;
  localStorage.setItem('conduit_active_conversation_id', convId);
  hasReachedOldestMessage = false;
  unreadBelowCount = 0;
  updateScrollBottomButton();
  updateActiveConversationVisual();
  showView('view-chat');
  clearReply();
  cancelEditMessage();
  if (state.audioRecorder && state.audioRecorder.isRecording) {
    cancelVoiceRecording();
  }

  const conv = state.conversations.find(c => c.id === convId);
  if (conv) {
    const displayTitle = formatConversationTitle(conv);
    el.activeChatTitle.textContent = displayTitle;
    const fallbackIcon = conv.channel_type === 'voice' ? '🔊' : (conv.channel_type === 'text' ? '#' : '');
    el.activeChatAvatar.innerHTML = getAvatarHTML(conv.avatar_url, displayTitle, fallbackIcon);
    el.activeChatSubtitle.textContent = conv.contact_phone && isLegibleName(conv.title)
      ? `${conv.contact_phone} | Activo en conduitd`
      : `ID: ${conv.id.substring(0, 8)}... | Activo en conduitd`;
    const btnRename = document.getElementById('btn-rename-contact');
    const renameForm = document.getElementById('rename-contact-form');
    if (renameForm) renameForm.classList.add('hidden');
    if (btnRename) {
      btnRename.classList.toggle('hidden', Boolean(conv.is_group || !conv.contact_id));
    }
  }
  updateChannelSelector(conv);
  if (el.btnCreatePoll) {
    el.btnCreatePoll.classList.toggle('hidden', !providerSupportsPollCreate(conv));
  }
  // S4: un grupo abandonado deja el composer bloqueado con motivo visible.
  updateComposerLeftState();

  if (window.conduitAPI && typeof window.conduitAPI.getPinnedMessages === 'function') {
    try {
      const pinnedMsgs = await window.conduitAPI.getPinnedMessages(convId);
      state.pinnedMessages.set(convId, pinnedMsgs || []);
      if (state.activeConversationId === convId) {
        updatePinnedBanner();
      }
    } catch (e) {
      console.error('Error fetching pinned messages:', e);
    }
  }

  // 1. Si los mensajes ya están en caché local, renderizarlos de inmediato sin esperar la red
  const cached = state.messageCache.get(convId);
  if (cached && cached.messages && cached.messages.length > 0) {
    renderMessages(cached.messages);
    hideLoadingBar();
    markActiveConversationAsRead(convId);
    // Continuar en segundo plano para verificar si llegaron nuevos mensajes
  } else {
    // 2. Si no están en caché, mostrar estado de carga inicial
    el.messagesContainer.innerHTML = '<div class="loading-state"><i class="fa-solid fa-spinner fa-spin"></i> Cargando mensajes...</div>';
    showLoadingBar();
  }

  try {
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error('Tiempo de espera agotado al consultar conduitd')), 6000)
    );
    
    // Traer los 30 mensajes más recientes
    const messages = await Promise.race([
      window.conduitAPI.getMessages(convId, 30, ''),
      timeoutPromise
    ]);
    let msgList = messages || [];

    // Primera carga de un chat sin mensajes locales: el core le está pidiendo la
    // última página al proveedor, así que se reintenta antes de mostrar el vacío.
    if (msgList.length === 0) {
      msgList = await fetchPageWithRetry(convId, '', 2, 1400);
    }

    // Guardar en caché cliente
    state.messageCache.set(convId, {
      messages: msgList,
      lastFetch: Date.now()
    });

    // Renderizar si el usuario sigue en esta misma conversación
    if (state.activeConversationId === convId) {
      renderMessages(msgList);
      markActiveConversationAsRead(convId);
    }
  } catch (err) {
    console.error('Error selectConversation:', err);
    if (state.activeConversationId === convId) {
      el.messagesContainer.innerHTML = `<div class="loading-state" style="color:var(--danger)">No se pudieron cargar los mensajes: ${err.message}</div>`;
    }
  } finally {
    hideLoadingBar();
  }
  restoreDraftForConversation(convId);
}

// El proveedor entrega el historial de forma asíncrona: una página vacía puede
// significar "todavía no llegó", no "no hay más". Reintenta antes de rendirse.
async function fetchPageWithRetry(convId, beforeId, attempts = 3, waitMs = 1400) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const page = await window.conduitAPI.getMessages(convId, 30, beforeId);
    if (page && page.length > 0) return page;
    if (attempt < attempts - 1) {
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  return [];
}

// Cargar mensajes históricos más viejos al hacer scroll hacia arriba (Paginación Infinita)
async function loadOlderMessages() {
  if (isLoadingOlderMessages || hasReachedOldestMessage || !state.activeConversationId) return;

  const cached = state.messageCache.get(state.activeConversationId);
  if (!cached || !cached.messages || cached.messages.length === 0) return;

  // Ordenar para encontrar el mensaje más viejo actualmente cargado
  const sorted = [...cached.messages].sort((a, b) => (Number(a.sent_at_unix) || 0) - (Number(b.sent_at_unix) || 0));
  const oldestMsg = sorted[0];
  if (!oldestMsg) return;

  isLoadingOlderMessages = true;
  showLoadingBar();

  try {
    const olderMsgs = await fetchPageWithRetry(state.activeConversationId, oldestMsg.id || oldestMsg.remote_message_id);
    if (!olderMsgs || olderMsgs.length === 0) {
      hasReachedOldestMessage = true;
      return;
    }

    // Unir mensajes viejos evitando duplicados
    const existingIds = new Set(cached.messages.map(m => m.id));
    olderMsgs.forEach(m => {
      if (!existingIds.has(m.id)) {
        cached.messages.push(m);
      }
    });

    // Guardar altura previa para mantener la posición del scroll
    const prevScrollHeight = el.messagesContainer.scrollHeight;
    const prevScrollTop = el.messagesContainer.scrollTop;

    // Renderizar lista completa unificada sin autoscroll
    renderMessages(cached.messages, false);

    // Ajustar scroll para que la pantalla mantenga la posición visual exacta
    const newScrollHeight = el.messagesContainer.scrollHeight;
    el.messagesContainer.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight);
    updateScrollBottomButton();
  } catch (err) {
    console.error('Error loadOlderMessages:', err);
  } finally {
    isLoadingOlderMessages = false;
    hideLoadingBar();
  }
}

// Actualizar clase 'active' en el sidebar y limpiar visualmente el badge de no leídos
function updateActiveConversationVisual() {
  const items = el.conversationList.querySelectorAll('.conversation-item');
  items.forEach(it => {
    if (it.dataset.convId === state.activeConversationId) {
      it.classList.add('active');
      const unreadBadge = it.querySelector('.unread-pill');
      if (unreadBadge) {
        unreadBadge.remove(); // Quitar de inmediato la píldora de no leídos al abrir el chat
      }
    } else {
      it.classList.remove('active');
    }
  });
}

function formatDateDivider(unixSeconds) {
  if (!unixSeconds) return 'Mensajes';
  const d = new Date(unixSeconds * 1000);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  
  const diffTime = today.getTime() - msgDay.getTime();
  const diffDays = Math.round(diffTime / (1000 * 3600 * 24));

  if (diffDays === 0) return 'Hoy';
  if (diffDays === 1) return 'Ayer';
  if (diffDays < 7 && diffDays > 1) {
    return d.toLocaleDateString([], { weekday: 'long' });
  }
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}

// Fase 4: cuerpo enriquecido (entidades de Telegram o Markdown seguro).
function renderMessageBodyHTML(msg) {
  if (!msg) return '';
  if (msg.content_type === 'call' && typeof renderCallEventHTML === 'function') {
    return renderCallEventHTML(msg);
  }
  if (msg.content_type === 'event' && typeof renderEventCardHTML === 'function') {
    return renderEventCardHTML(msg);
  }
  if (!msg.body) return '';
  const mod = (typeof window !== 'undefined' && window.ConduitRichText) ? window.ConduitRichText : null;
  if (mod && typeof mod.renderBody === 'function') {
    const settings = state.settings || {};
    return mod.renderBody(msg.body, msg.text_entities || [], settings.enable_markdown !== false);
  }
  return linkifyMessageBody(msg.body);
}

function renderMessages(messages, autoScroll = true) {
  if (!messages || messages.length === 0) {
    el.messagesContainer.innerHTML = `
      <div class="empty-conversation-state">
        <i class="fa-regular fa-message empty-icon"></i>
        <h3>Sin mensajes</h3>
        <p>Inicia la conversación enviando un mensaje a través de conduitd.</p>
      </div>`;
    updatePinnedBanner();
    return;
  }

  el.messagesContainer.innerHTML = '';
  // Orden cronológico: el mensaje más viejo arriba y el más nuevo abajo de todo
  const sorted = [...messages].sort((a, b) => (Number(a.sent_at_unix) || 0) - (Number(b.sent_at_unix) || 0));

  // Fase 4: mensajes que comparten album_id se fusionan en una sola burbuja con
  // todos sus adjuntos (grid de álbum) conservando el orden cronológico.
  const displayMessages = [];
  const albumBuckets = new Map();
  for (const msg of sorted) {
    const albumId = msg && msg.album_id ? String(msg.album_id) : '';
    if (!albumId) {
      displayMessages.push(msg);
      continue;
    }
    const key = `${albumId}|${msg.sender_type || ''}|${msg.sender_remote_id || ''}`;
    const existing = albumBuckets.get(key);
    if (existing) {
      existing.attachments = [...(existing.attachments || []), ...(msg.attachments || [])];
      continue;
    }
    const merged = Object.assign({}, msg, { attachments: [...(msg.attachments || [])] });
    albumBuckets.set(key, merged);
    displayMessages.push(merged);
  }

  let lastDateKey = null;

  displayMessages.forEach(msg => {
    // Agrupar e insertar divisor de fecha si cambió el día
    if (msg.sent_at_unix) {
      const msgDate = new Date(msg.sent_at_unix * 1000);
      const dateKey = `${msgDate.getFullYear()}-${msgDate.getMonth()}-${msgDate.getDate()}`;
      if (dateKey !== lastDateKey) {
        lastDateKey = dateKey;
        const divider = document.createElement('div');
        divider.className = 'message-date-divider';
        divider.innerHTML = `<span class="date-pill">${formatDateDivider(msg.sent_at_unix)}</span>`;
        el.messagesContainer.appendChild(divider);
      }
    }

    appendMessageBubble(msg);
  });

  if (autoScroll) {
    scrollMessagesToBottom();
  }
  updatePinnedBanner();
}

// Detecta si un mensaje está compuesto únicamente por 1 a 3 emojis (para renderizarlo más grande con animación)
function isOnlyEmojis(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const emojiRegex = /^(?:\s*(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})(?:\uFE0F|\u200D(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})*|\p{Emoji_Modifier})*\s*){1,3}$/u;
  return emojiRegex.test(trimmed);
}

function appendMessageBubble(msg) {
  if (!msg) return;

  // 1. Deduplicación por id o remote_message_id en el DOM
  if (msg.id && el.messagesContainer.querySelector(`.message-row[data-msg-id="${msg.id}"]`)) {
    return;
  }
  if (msg.remote_message_id && el.messagesContainer.querySelector(`.message-row[data-remote-id="${msg.remote_message_id}"]`)) {
    return;
  }

  const isOutgoing = msg.sender_type === 'USER' || msg.sender_type === 'OUTGOING' || msg.sender_type === 'me';

  // 2. Si es mensaje saliente ('me'), verificar si el último mensaje saliente en el DOM tiene el mismo contenido
  // para actualizar sus identificadores en vez de agregar una segunda burbuja idéntica
  if (isOutgoing) {
    const existingOutgoingRows = el.messagesContainer.querySelectorAll('.message-row.outgoing');
    if (existingOutgoingRows.length > 0) {
      const lastRow = existingOutgoingRows[existingOutgoingRows.length - 1];
      const bodyEl = lastRow.querySelector('.msg-body');
      if (bodyEl && bodyEl.textContent.trim() === (msg.body || '').trim()) {
        if (msg.id) lastRow.dataset.msgId = msg.id;
        if (msg.remote_message_id) lastRow.dataset.remoteId = msg.remote_message_id;
        return;
      }
    }
  }

  const row = document.createElement('div');
  row.className = `message-row ${isOutgoing ? 'outgoing' : 'incoming'}`;
  if (msg.id) row.dataset.msgId = msg.id;
  if (msg.remote_message_id) row.dataset.remoteId = msg.remote_message_id;

  const timeStr = msg.sent_at_unix 
    ? new Date(msg.sent_at_unix * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) 
    : '';

  // Determinar datos de la conversación activa para los mensajes entrantes
  const currentConv = state.conversations.find(c => c.id === state.activeConversationId);
  const convTitle = (currentConv && currentConv.title) ? currentConv.title : 'Contacto';

  // Nombre de quien envió el mensaje
  let senderName = '';
  if (!isOutgoing) {
    if (msg.sender_type && msg.sender_type !== 'contact' && msg.sender_type !== 'Remoto') {
      senderName = msg.sender_type; // Nombre del participante en grupos
    } else {
      senderName = convTitle; // Nombre del contacto en chats individuales
    }
  }

  // Avatar e inicial
  let msgAvatarHTML = '';
  if (isOutgoing) {
    const convProvider = currentConv ? providerKindOf(currentConv) : '';
    const myAccount = (convProvider && state.accounts.find(a => String(a.provider || '').toLowerCase() === convProvider)) || state.accounts[0];
    const myName = (myAccount && (myAccount.label || myAccount.identifier)) ? (myAccount.label || myAccount.identifier) : 'YO';
    let myAvatar = '';
    const myContact = findMyAccountContact(myAccount);
    if (myContact && myContact.avatar_url) {
      myAvatar = myContact.avatar_url;
    }
    msgAvatarHTML = getAvatarHTML(myAvatar, myName);
  } else {
    let avatarUrl = '';
    if (currentConv && currentConv.is_group) {
      // En grupos: buscar el avatar del participante remitente en state.contacts
      if (senderName && state.contacts && state.contacts.length > 0) {
        const cleanSender = senderName.trim().toLowerCase();
        const contactMatch = state.contacts.find(c => {
          if (!c.display_name) return false;
          const cName = c.display_name.trim().toLowerCase();
          return cName === cleanSender || cName.startsWith(cleanSender) || cleanSender.startsWith(cName);
        });
        if (contactMatch && contactMatch.avatar_url) {
          avatarUrl = contactMatch.avatar_url;
        }
      }
    } else if (currentConv) {
      // En chats 1-a-1: usar el avatar de la conversación/contacto
      avatarUrl = currentConv.avatar_url || '';
    }
    msgAvatarHTML = getAvatarHTML(avatarUrl, senderName || 'Contacto');
  }

  // Proveedor asociado (badge sobre el avatar)
  const prov = providerInfoForMessage(msg, currentConv);
  const provBadge = prov.badge;
  const provIcon = prov.icon;
  const provStyle = providerBadgeStyleAttr(prov);

  const avatarHTML = `
    <div class="msg-avatar" style="${isOutgoing ? 'background:#2b5278;' : 'background:#4752c4;'}">
      ${msgAvatarHTML}
      <div class="msg-avatar-badge ${provBadge}"${provStyle}><i class="${provIcon}"></i></div>
    </div>
  `;

  // Renderizar Adjuntos Multimedia (Fotos, Audios, Documentos, Videos, GIFs)
  let attachmentsHTML = '';
  if (msg.attachments && msg.attachments.length > 0) {
    if (msg.id) {
      attachmentSigByMessage.set(msg.id, attachmentsSignature(msg.attachments));
      attachmentsByMessage.set(msg.id, msg.attachments);
    }
    const isAlbum = !!msg.album_id || msg.attachments.length > 1;
    const gridClass = isAlbum ? ' msg-album-grid' : '';
    attachmentsHTML = `<div class="msg-attachments${gridClass}">` + msg.attachments.map(att =>
      renderGuardedAttachmentHTML(att, { msgSpoiler: !!msg.has_spoiler, msgViewOnce: !!msg.view_once })
    ).join('') + `</div>`;
  }

  // Renderizar Encuesta (Poll)
  let pollHTML = '';
  if (msg.poll) {
    pollHTML = renderPollHTML(msg.poll, msg.id);
  }

  // Renderizar Botones Interactivos (Inline Keyboards & Quick Replies)
  let buttonsHTML = '';
  if (msg.button_rows && msg.button_rows.length > 0) {
    buttonsHTML = renderButtonsHTML(msg.button_rows, msg.id);
  }

  // Renderizar Tarjeta de Ubicación
  let locationHTML = '';
  if (msg.location) {
    const lat = Number(msg.location.latitude) || 0;
    const lon = Number(msg.location.longitude) || 0;
    const mapURL = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
    locationHTML = `
      <div class="msg-location-card">
        <div class="location-header"><i class="fa-solid fa-location-dot"></i> ${escapeHTML(msg.location.title || 'Ubicación')}</div>
        ${msg.location.address ? `<div class="location-address">${escapeHTML(msg.location.address)}</div>` : ''}
        <div class="location-coords">${lat.toFixed(6)}, ${lon.toFixed(6)}</div>
        <a class="btn-open-map" href="${escapeHTML(mapURL)}" data-external-url="${escapeHTML(mapURL)}" data-url="${escapeHTML(mapURL)}">
          <span>Ver en mapa</span> <i class="fa-solid fa-arrow-up-right-from-square"></i>
        </a>
      </div>
    `;
  }

  // Renderizar Tarjeta de Contacto Compartido
  let contactCardHTML = '';
  if (msg.shared_contact) {
    contactCardHTML = `
      <div class="msg-contact-card">
        <div class="contact-card-icon"><i class="fa-solid fa-user"></i></div>
        <div class="contact-card-info">
          <span class="contact-card-name">${escapeHTML(msg.shared_contact.display_name || 'Contacto')}</span>
          <span class="contact-card-phone">${escapeHTML(msg.shared_contact.phone_number || '')}</span>
        </div>
        <div class="contact-card-actions">
          <button type="button" class="btn-copy-contact" data-phone="${escapeHTML(msg.shared_contact.phone_number || '')}" onclick="copySharedContactPhone(this.getAttribute('data-phone'))" title="Copiar número">Copiar número</button>
        </div>
      </div>
    `;
  }

  // Renderizar Tarjeta de Video Social (YouTube, TikTok, Instagram) o Vista Previa de Enlace
  let socialVideoHTML = '';
  let linkPreviewHTML = '';
  let pendingLinkPreviewUrl = '';
  if (msg.body && !msg.poll && !msg.location && !msg.shared_contact) {
    const social = parseSocialVideoLink(msg.body);
    if (social) {
      socialVideoHTML = renderSocialVideoCardHTML(social);
    } else {
      const firstUrl = extractFirstHttpUrl(msg.body);
      if (firstUrl) {
        if (linkPreviewCache.has(firstUrl)) {
          const cached = linkPreviewCache.get(firstUrl);
          if (cached) linkPreviewHTML = renderLinkPreviewCardHTML(cached);
        } else {
          linkPreviewHTML = `<div class="link-preview-slot" data-preview-url="${escapeHTML(firstUrl)}"></div>`;
          pendingLinkPreviewUrl = firstUrl;
        }
      }
    }
  }

  // Renderizar Mensaje Citado (Quote / Reply)
  let quoteHTML = '';
  if (msg.reply_to_message_id) {
    quoteHTML = `
      <div class="msg-quoted-reply" data-reply-to-id="${escapeHTML(msg.reply_to_message_id)}">
        <span class="quoted-sender">${escapeHTML(msg.reply_to_sender || 'Mensaje citado')}</span>
        <span class="quoted-text">${escapeHTML(msg.reply_to_body || '')}</span>
      </div>
    `;
  }

  // Renderizar Reacciones en burbuja
  let reactionsHTML = '';
  if (msg.reactions && msg.reactions.length > 0) {
    reactionsHTML = `<div class="msg-reactions">` + msg.reactions.map(r => `
      <button class="reaction-pill ${r.includes_me ? 'active' : ''}" data-msg-id="${escapeHTML(msg.id || '')}" data-emoji="${escapeHTML(r.emoji)}" title="${escapeHTML((r.senders || []).join(', '))}">
        <span class="reaction-emoji">${escapeHTML(r.emoji)}</span>
        <span class="reaction-count">${r.count}</span>
      </button>
    `).join('') + `</div>`;
  }

  // Barra de acciones al pasar sobre el mensaje (Responder / Reaccionar / Fijar / Editar / Eliminar)
  const actionsHTML = `
    <div class="msg-action-toolbar">
      <button class="msg-action-btn btn-action-reply" title="Responder"><i class="fa-solid fa-reply"></i></button>
      <button class="msg-action-btn btn-action-forward" title="Reenviar"><i class="fa-solid fa-share"></i></button>
      <button class="msg-action-btn btn-action-react" title="Reaccionar"><i class="fa-regular fa-face-smile"></i></button>
      <button class="msg-action-btn btn-action-pin" title="${msg.is_pinned ? 'Desfijar' : 'Fijar'}"><i class="fa-solid fa-thumbtack ${msg.is_pinned ? 'pinned-active' : ''}"></i></button>
      <button class="msg-action-btn btn-action-copy" title="Copiar"><i class="fa-solid fa-copy"></i></button>
      ${isOutgoing ? `<button class="msg-action-btn btn-action-edit" title="Editar"><i class="fa-solid fa-pen"></i></button>` : ''}
      ${isOutgoing ? `<button class="msg-action-btn btn-action-delete" title="Eliminar para todos"><i class="fa-solid fa-trash"></i></button>` : ''}
      <button class="msg-action-btn btn-action-forget" title="Eliminar para mí"><i class="fa-solid fa-trash-can"></i></button>
      <div class="quick-reaction-popup hidden">
        <span class="quick-emoji" data-emoji="👍">👍</span>
        <span class="quick-emoji" data-emoji="❤️">❤️</span>
        <span class="quick-emoji" data-emoji="😂">😂</span>
        <span class="quick-emoji" data-emoji="😮">😮</span>
        <span class="quick-emoji" data-emoji="😢">😢</span>
        <span class="quick-emoji" data-emoji="🙏">🙏</span>
        <span class="quick-emoji" data-emoji="🔥">🔥</span>
        <button type="button" class="quick-reaction-more" title="Más emojis">＋</button>
      </div>
    </div>
  `;

  const isJumbo = isOnlyEmojis(msg.body);
  const selectionActive = Boolean(state.selection && state.selection.active);
  const isSelected = selectionActive && (state.selection.ids || []).indexOf(msg.id) >= 0;
  const selectHTML = selectionActive
    ? `<input type="checkbox" class="msg-select-check" data-msg-id="${escapeHTML(msg.id || '')}" ${isSelected ? 'checked' : ''} />`
    : '';

  const bubbleHTML = `
    <div class="message-bubble ${isOutgoing ? 'outgoing' : 'incoming'}">
      ${actionsHTML}
      ${msg.is_pinned ? `<div class="msg-pinned-indicator"><i class="fa-solid fa-thumbtack"></i> Fijado</div>` : ''}
      ${msg.is_forwarded ? `<div class="msg-forwarded-indicator"><i class="fa-solid fa-share"></i> Reenviado${msg.forwarded_from ? ` de ${escapeHTML(msg.forwarded_from)}` : ''}</div>` : ''}
      ${!isOutgoing ? senderLabelHTML(msg, currentConv, senderName) : ''}
      ${quoteHTML}
      ${attachmentsHTML}
      ${locationHTML}
      ${contactCardHTML}
      ${pollHTML}
      ${msg.body && !msg.poll && !msg.location && !msg.shared_contact ? `<div class="msg-body ${isJumbo ? 'emoji-jumbo' : ''}">${renderMessageBodyHTML(msg)}</div>` : ''}
      ${socialVideoHTML}
      ${linkPreviewHTML}
      ${buttonsHTML}
      <div class="msg-meta">
        <span>${timeStr}</span>
        ${msg.is_edited ? '<span class="msg-edited-badge">(editado)</span>' : ''}
        ${isOutgoing ? renderMessageStatusIcon(msg.status, msg.error) : ''}
      </div>
      ${reactionsHTML}
    </div>
  `;

  if (isOutgoing) {
    row.innerHTML = selectHTML + bubbleHTML + avatarHTML;
  } else {
    row.innerHTML = selectHTML + avatarHTML + bubbleHTML;
  }
  if (selectionActive) {
    row.classList.toggle('selected', isSelected);
    const selCheck = row.querySelector('.msg-select-check');
    if (selCheck) {
      selCheck.addEventListener('click', (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        window.toggleMessageSelection(msg.id);
      });
    }
  }

  if (pendingLinkPreviewUrl) {
    loadLinkPreviewIntoRow(row, pendingLinkPreviewUrl);
  }

  // Asignar listeners interactivos a la burbuja
  const btnReply = row.querySelector('.btn-action-reply');
  if (btnReply) {
    btnReply.addEventListener('click', () => setReplyTarget(msg));
  }

  const btnForward = row.querySelector('.btn-action-forward');
  if (btnForward) {
    btnForward.addEventListener('click', () => openForwardModal(msg));
  }

  const btnPin = row.querySelector('.btn-action-pin');
  if (btnPin) {
    btnPin.addEventListener('click', () => handlePinMessage(msg.id, !msg.is_pinned));
  }

  const btnEdit = row.querySelector('.btn-action-edit');
  if (btnEdit) {
    btnEdit.addEventListener('click', () => startEditMessage(msg));
  }

  const btnDelete = row.querySelector('.btn-action-delete');
  if (btnDelete) {
    btnDelete.addEventListener('click', () => handleDeleteMessage(msg.id, true));
  }

  const btnDeleteMe = row.querySelector('.btn-action-forget');
  if (btnDeleteMe) {
    btnDeleteMe.addEventListener('click', () => handleDeleteMessage(msg.id, false));
  }

  const btnCopy = row.querySelector('.btn-action-copy');
  if (btnCopy) {
    btnCopy.addEventListener('click', () => window.copyMessageText(msg.body || ''));
  }

  const btnMoreReactions = row.querySelector('.quick-reaction-more');
  if (btnMoreReactions) {
    btnMoreReactions.addEventListener('click', (e) => {
      e.stopPropagation();
      if (popup) popup.classList.add('hidden');
      window.openReactionPicker(msg.id);
    });
  }

  const btnReact = row.querySelector('.btn-action-react');
  const popup = row.querySelector('.quick-reaction-popup');
  if (btnReact && popup) {
    btnReact.addEventListener('click', (e) => {
      e.stopPropagation();
      if (el.messagesContainer) {
        el.messagesContainer.querySelectorAll('.quick-reaction-popup:not(.hidden)').forEach(p => {
          if (p !== popup) p.classList.add('hidden');
        });
      }
      popup.classList.toggle('hidden');
    });
  }

  const emojis = row.querySelectorAll('.quick-emoji');
  emojis.forEach(em => {
    em.addEventListener('click', (e) => {
      e.stopPropagation();
      em.classList.add('emoji-pop');
      if (popup) popup.classList.add('hidden');
      const emChar = em.dataset.emoji;
      if (emChar && msg.id) toggleReaction(msg.id, emChar);
    });
  });

  attachReactionListeners(row.querySelector('.msg-reactions'), msg.id);
  attachPollListeners(row.querySelector('.msg-poll-card'), msg.id);
  attachButtonListeners(row.querySelector('.msg-buttons-grid'), msg.id);

  const quoteEl = row.querySelector('.msg-quoted-reply');
  if (quoteEl) {
    quoteEl.addEventListener('click', () => {
      const parentId = quoteEl.dataset.replyToId;
      if (parentId && el.messagesContainer) {
        const targetRow = el.messagesContainer.querySelector(`.message-row[data-msg-id="${parentId}"]`);
        if (targetRow && typeof targetRow.scrollIntoView === 'function') {
          targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    });
  }

  el.messagesContainer.appendChild(row);
}

function scrollMessagesToBottom(smooth = false) {
  if (!el.messagesContainer) return;
  if (smooth) {
    el.messagesContainer.scrollTo({
      top: el.messagesContainer.scrollHeight,
      behavior: 'smooth'
    });
  } else {
    el.messagesContainer.scrollTop = el.messagesContainer.scrollHeight;
  }
  unreadBelowCount = 0;
  updateScrollBottomButton();
}

// ==========================================================================
// Quotes & Reactions Management
// ==========================================================================

function setReplyTarget(msg) {
  if (!msg) return;
  const isOutgoing = msg.sender_type === 'USER' || msg.sender_type === 'OUTGOING' || msg.sender_type === 'me';
  let senderName = 'Contacto';
  if (isOutgoing) {
    senderName = 'Tú';
  } else if (msg.sender_type && msg.sender_type !== 'contact' && msg.sender_type !== 'Remoto') {
    senderName = msg.sender_type;
  } else {
    const currentConv = state.conversations.find(c => c.id === state.activeConversationId);
    if (currentConv && currentConv.title) senderName = currentConv.title;
  }

  state.activeReply = {
    id: msg.id,
    remote_id: msg.remote_message_id,
    sender: senderName,
    body: msg.body || (msg.attachments && msg.attachments.length > 0 ? 'Archivo adjunto' : '')
  };

  if (el.composerReplyPreview) {
    if (el.replyPreviewSender) el.replyPreviewSender.textContent = senderName;
    if (el.replyPreviewText) el.replyPreviewText.textContent = state.activeReply.body || '';
    el.composerReplyPreview.classList.remove('hidden');
  }
  if (el.messageInput) {
    el.messageInput.focus();
  }
}

function clearReply() {
  state.activeReply = null;
  if (el.composerReplyPreview) {
    el.composerReplyPreview.classList.add('hidden');
    if (el.replyPreviewSender) el.replyPreviewSender.textContent = '';
    if (el.replyPreviewText) el.replyPreviewText.textContent = '';
  }
}

async function toggleReaction(messageId, emoji) {
  if (!messageId || !emoji) return;
  try {
    const res = await window.conduitAPI.sendReaction(messageId, emoji);
    if (res && res.reactions) {
      if (state.messageCache && state.messageCache.has(state.activeConversationId)) {
        const cached = state.messageCache.get(state.activeConversationId);
        if (cached && cached.messages) {
          const m = cached.messages.find(x => x.id === messageId || x.remote_message_id === messageId);
          if (m) m.reactions = res.reactions;
        }
      }
      updateMessageReactionsInDOM(messageId, res.reactions);
    }
  } catch (err) {
    console.error('Error toggling reaction:', err);
  }
}

function updateMessageReactionsInDOM(messageId, reactions) {
  if (!el.messagesContainer || !messageId) return;
  const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${messageId}"]`)
    || el.messagesContainer.querySelector(`.message-row[data-remote-id="${messageId}"]`);
  if (!row) return;
  let container = row.querySelector('.msg-reactions');
  if (!reactions || reactions.length === 0) {
    if (container) container.remove();
    return;
  }
  if (!container) {
    container = document.createElement('div');
    container.className = 'msg-reactions';
    const bubble = row.querySelector('.message-bubble');
    if (bubble) bubble.appendChild(container);
  }
  container.innerHTML = reactions.map(r => `
    <button class="reaction-pill ${r.includes_me ? 'active' : ''}" data-msg-id="${escapeHTML(messageId)}" data-emoji="${escapeHTML(r.emoji)}" title="${escapeHTML((r.senders || []).join(', '))}">
      <span class="reaction-emoji">${escapeHTML(r.emoji)}</span>
      <span class="reaction-count">${r.count}</span>
    </button>
  `).join('');
  attachReactionListeners(container, messageId);
}

function attachReactionListeners(container, messageId) {
  if (!container) return;
  const pills = container.querySelectorAll('.reaction-pill');
  pills.forEach(pill => {
    pill.addEventListener('click', () => {
      const emoji = pill.dataset.emoji;
      if (emoji) window.openReactionPopover(messageId, emoji);
    });
  });
}

// Popover de reactores: muestra quién reaccionó y permite quitar la propia reacción.
window.copyMessageText = (text) => {
  const body = String(text || '');
  if (!body) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(body).catch(() => {});
    }
  } catch (_) { /* clipboard best-effort */ }
  showNotice('Copiado');
  return true;
};

window.openReactionPopover = (messageId, emoji) => {
  const poll = null;
  let reaction = null;
  if (state.messageCache && typeof state.messageCache.forEach === 'function') {
    state.messageCache.forEach(entry => {
      const msgs = (entry && entry.messages) || [];
      const m = msgs.find(x => x && (x.id === messageId || x.remote_message_id === messageId));
      if (m && Array.isArray(m.reactions)) {
        reaction = m.reactions.find(r => r && r.emoji === emoji) || null;
      }
    });
  }
  state.reactionsPopover = {
    open: true,
    messageId,
    emoji,
    senders: reaction && reaction.senders ? reaction.senders : [],
    includesMe: Boolean(reaction && reaction.includes_me),
  };
  renderReactionPopoverModal();
  return state.reactionsPopover;
};

function renderReactionPopoverModal() {
  const info = state.reactionsPopover;
  let modal = document.getElementById('reaction-popover-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'reaction-popover-modal';
    modal.className = 'poll-modal-overlay hidden';
    document.body.appendChild(modal);
  }
  if (!info || !info.open) {
    modal.classList.add('hidden');
    modal.innerHTML = '';
    return;
  }
  const names = (info.senders || []).map(n => `<li>${escapeHTML(n)}</li>`).join('');
  modal.innerHTML = `
    <div class="poll-modal" role="dialog" aria-label="Reacciones del mensaje">
      <div class="poll-modal-header">
        <h4>${escapeHTML(info.emoji)} Reaccionaron</h4>
        <button type="button" class="icon-btn" data-close-reaction-popover="1"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <ul class="reaction-senders-list">${names || '<li class="poll-voters-empty">Sin detalle de remitentes.</li>'}</ul>
      ${info.includesMe ? '<button type="button" class="btn-card btn-secondary" data-remove-my-reaction="1">Quitar mi reacción</button>' : ''}
    </div>`;
  modal.classList.remove('hidden');
  const closeBtn = modal.querySelector('[data-close-reaction-popover]');
  if (closeBtn) closeBtn.addEventListener('click', () => window.closeReactionPopover());
  const removeBtn = modal.querySelector('[data-remove-my-reaction]');
  if (removeBtn) removeBtn.addEventListener('click', () => {
    window.closeReactionPopover();
    toggleReaction(info.messageId, info.emoji);
  });
}

window.closeReactionPopover = () => {
  if (state.reactionsPopover) state.reactionsPopover.open = false;
  renderReactionPopoverModal();
};

// Picker completo de reacciones (todos los emojis del panel del compositor).
window.openReactionPicker = (messageId) => {
  state.reactionPicker = { open: true, messageId };
  renderReactionPickerModal();
  return state.reactionPicker;
};

window.closeReactionPicker = () => {
  state.reactionPicker = { open: false, messageId: '' };
  renderReactionPickerModal();
};

function renderReactionPickerModal() {
  const info = state.reactionPicker;
  let modal = document.getElementById('reaction-picker-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'reaction-picker-modal';
    modal.className = 'poll-modal-overlay hidden';
    document.body.appendChild(modal);
  }
  if (!info || !info.open) {
    modal.classList.add('hidden');
    modal.innerHTML = '';
    return;
  }
  const allEmojis = [];
  (typeof EMOJI_GROUPS !== 'undefined' ? EMOJI_GROUPS : []).forEach(group => {
    (group.emojis || []).forEach(e => allEmojis.push(e));
  });
  const grid = allEmojis.map(e => `<button type="button" class="reaction-picker-item" data-emoji="${escapeHTML(e)}">${e}</button>`).join('');
  modal.innerHTML = `
    <div class="poll-modal" role="dialog" aria-label="Elegir reacción">
      <div class="poll-modal-header">
        <h4>Reaccionar</h4>
        <button type="button" class="icon-btn" data-close-reaction-picker="1"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="reaction-picker-grid">${grid}</div>
    </div>`;
  modal.classList.remove('hidden');
  const closeBtn = modal.querySelector('[data-close-reaction-picker]');
  if (closeBtn) closeBtn.addEventListener('click', () => window.closeReactionPicker());
  const items = modal.querySelectorAll ? modal.querySelectorAll('.reaction-picker-item') : [];
  items.forEach(item => {
    item.addEventListener('click', () => {
      const emoji = item.dataset.emoji;
      window.closeReactionPicker();
      if (emoji && info.messageId) toggleReaction(info.messageId, emoji);
    });
  });
}

// Selección múltiple (bulk): copiar, reenviar y eliminar varios mensajes.
window.toggleSelectionMode = (force) => {
  const active = force === undefined ? !(state.selection && state.selection.active) : Boolean(force);
  state.selection = { active, ids: active ? [] : [] };
  renderSelectionToolbar();
  if (state.activeConversationId && state.messageCache && state.messageCache.has(state.activeConversationId)) {
    const cached = state.messageCache.get(state.activeConversationId);
    if (cached && cached.messages) renderMessages(cached.messages);
  }
  return state.selection;
};

window.toggleMessageSelection = (messageId) => {
  if (!messageId || !state.selection || !state.selection.active) return;
  const ids = state.selection.ids || [];
  const idx = ids.indexOf(messageId);
  if (idx >= 0) ids.splice(idx, 1); else ids.push(messageId);
  state.selection.ids = ids;
  renderSelectionToolbar();
  if (el.messagesContainer) {
    const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${messageId}"]`);
    if (row) {
      row.classList.toggle('selected', ids.indexOf(messageId) >= 0);
      const check = row.querySelector('.msg-select-check');
      if (check) check.checked = ids.indexOf(messageId) >= 0;
    }
  }
};

function renderSelectionToolbar() {
  let bar = document.getElementById('selection-toolbar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'selection-toolbar';
    bar.className = 'selection-toolbar hidden';
    document.body.appendChild(bar);
  }
  const sel = state.selection || { active: false, ids: [] };
  if (!sel.active) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const count = (sel.ids || []).length;
  bar.innerHTML = `
    <span class="selection-count">${count} seleccionado${count === 1 ? '' : 's'}</span>
    <button type="button" class="btn-card btn-secondary" data-bulk-action="copy" ${count ? '' : 'disabled'}>Copiar</button>
    <button type="button" class="btn-card btn-secondary" data-bulk-action="forward" ${count ? '' : 'disabled'}>Reenviar</button>
    <button type="button" class="btn-card btn-danger" data-bulk-action="delete" ${count ? '' : 'disabled'}>Eliminar para mí</button>
    <button type="button" class="btn-card btn-secondary" data-bulk-action="cancel">Cancelar</button>`;
  bar.classList.remove('hidden');
  bar.querySelectorAll('[data-bulk-action]').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.bulkAction;
      if (action === 'copy') window.bulkCopySelected();
      else if (action === 'forward') window.bulkForwardSelected();
      else if (action === 'delete') window.bulkDeleteSelected(false);
      else window.toggleSelectionMode(false);
    });
  });
}

function selectedMessages() {
  const ids = (state.selection && state.selection.ids) || [];
  const out = [];
  const convId = state.activeConversationId;
  if (state.messageCache && state.messageCache.has(convId)) {
    const msgs = (state.messageCache.get(convId) || {}).messages || [];
    ids.forEach(id => {
      const m = msgs.find(x => x && (x.id === id || x.remote_message_id === id));
      if (m) out.push(m);
    });
  }
  return out;
}

window.bulkCopySelected = () => {
  const msgs = selectedMessages();
  if (!msgs.length) return 0;
  const text = msgs.map(m => m.body || '').filter(Boolean).join('\n');
  window.copyMessageText(text);
  return msgs.length;
};

window.bulkForwardSelected = async () => {
  const ids = (state.selection && state.selection.ids) || [];
  const target = state.forwardTargetConversationId || (state.conversations && state.conversations[0] && state.conversations[0].id);
  if (!ids.length || !target || !window.conduitAPI || typeof window.conduitAPI.forwardMessage !== 'function') return null;
  try {
    const res = await window.conduitAPI.forwardMessage(ids.slice(), target, false, false);
    window.toggleSelectionMode(false);
    return res;
  } catch (err) {
    showNotice('No se pudieron reenviar los mensajes: ' + (err.message || err), true);
    return null;
  }
};

window.bulkDeleteSelected = async (forEveryone = false) => {
  const ids = ((state.selection && state.selection.ids) || []).slice();
  for (const id of ids) {
    await handleDeleteMessage(id, forEveryone);
  }
  window.toggleSelectionMode(false);
  return ids.length;
};

// ==========================================================================
// Typing y borradores (Fase 2)
// ==========================================================================

function updateTypingIndicator(conversationId) {
  if (!conversationId || conversationId !== state.activeConversationId) return;
  const info = (state.typingByConversation || {})[conversationId];
  if (!info || !el.activeChatSubtitle) return;
  if (state.conversationSubtitleBase === undefined) {
    state.conversationSubtitleBase = el.activeChatSubtitle.textContent || '';
  }
  const label = info.state === 'recording_audio' ? 'grabando audio...' : 'escribiendo...';
  el.activeChatSubtitle.textContent = label;
  clearTimeout(state.typingIndicatorTimer);
  state.typingIndicatorTimer = setTimeout(() => {
    if (state.typingByConversation) delete state.typingByConversation[conversationId];
    if (el.activeChatSubtitle && state.conversationSubtitleBase !== undefined) {
      el.activeChatSubtitle.textContent = state.conversationSubtitleBase;
    }
  }, 5000);
}

let typingActionSentAt = 0;
function notifyTypingToProvider(conversationId) {
  if (!conversationId || !window.conduitAPI || typeof window.conduitAPI.sendChatAction !== 'function') return;
  const now = Date.now();
  if (now - typingActionSentAt < 4000) return;
  typingActionSentAt = now;
  window.conduitAPI.sendChatAction(conversationId, 'typing').catch(() => {});
}

let draftSaveTimer = null;
function scheduleDraftSave(conversationId, body) {
  if (!conversationId || !window.conduitAPI || typeof window.conduitAPI.saveDraft !== 'function') return;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    const replyId = (state.replyTarget && state.replyTarget.id) || '';
    window.conduitAPI.saveDraft(conversationId, body, replyId).catch(() => {});
  }, 600);
}

async function restoreDraftForConversation(conversationId) {
  if (!conversationId || !window.conduitAPI || typeof window.conduitAPI.listDrafts !== 'function') return;
  if (el.messageInput && String(el.messageInput.value || '').trim() !== '') return;
  try {
    const res = await window.conduitAPI.listDrafts();
    const drafts = (res && res.drafts) || [];
    const draft = drafts.find(d => d && d.conversation_id === conversationId);
    if (draft && draft.body && el.messageInput && String(el.messageInput.value || '').trim() === '') {
      el.messageInput.value = draft.body;
      resizeMessageInput();
    }
  } catch (_) { /* borradores best-effort */ }
}

function clearDraftForConversation(conversationId) {
  if (!conversationId || !window.conduitAPI || typeof window.conduitAPI.clearDraft !== 'function') return;
  window.conduitAPI.clearDraft(conversationId).catch(() => {});
}

// ==========================================================================
// Polls Management
// ==========================================================================

const POLL_CREATE_CAPABILITY = 'poll_create';

function providerSupportsPollCreate(conv) {
  if (!conv) return false;
  const provider = safeProviderId(providerKindOf(conv));
  return providerCapabilities(provider).indexOf(POLL_CREATE_CAPABILITY) >= 0;
}

function getCachedPoll(messageId) {
  if (!messageId || !state.messageCache || typeof state.messageCache.forEach !== 'function') return null;
  let found = null;
  state.messageCache.forEach(entry => {
    const msgs = (entry && entry.messages) || [];
    const m = msgs.find(x => x && (x.id === messageId || x.remote_message_id === messageId));
    if (m && m.poll) found = m.poll;
  });
  return found;
}

function formatPollCloseTime(unix) {
  const n = Number(unix) || 0;
  if (n <= 0) return '';
  try {
    return new Date(n * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (_) {
    return '';
  }
}

function renderPollHTML(poll, messageId) {
  if (!poll) return '';
  const totalVotes = Number(poll.total_votes) || 0;
  const isClosed = Boolean(poll.is_closed);
  const isMultiple = (Number(poll.selectable_count) || 1) > 1;
  const hideResults = Boolean(poll.hide_results_until_close) && !isClosed;
  const closeAt = formatPollCloseTime(poll.close_at_unix);
  const canClose = !isClosed && Boolean(poll.creator_is_me);
  const canViewVoters = !hideResults && !poll.is_anonymous && totalVotes > 0;

  const optionsHTML = (poll.options || []).map(opt => {
    const vCount = Number(opt.vote_count) || 0;
    const percent = totalVotes > 0 ? Math.round((vCount / totalVotes) * 100) : 0;
    const isChosen = Boolean(opt.chosen);
    const optId = opt.id !== undefined && opt.id !== null ? String(opt.id) : String(opt.text || '');
    const results = hideResults ? 'Resultados ocultos hasta el cierre' : `${percent}% (${vCount})`;
    return `
      <div class="poll-option-row ${isChosen ? 'chosen' : ''}" data-msg-id="${escapeHTML(messageId || '')}" data-opt-id="${escapeHTML(optId)}" data-opt-text="${escapeHTML(opt.text || '')}">
        <div class="poll-option-bar" style="width: ${isClosed || hideResults ? 0 : percent}%;"></div>
        <div class="poll-option-content">
          <div class="poll-option-left">
            <span class="poll-option-indicator"></span>
            <span class="poll-option-text">${escapeHTML(opt.text)}</span>
          </div>
          <span class="poll-option-percent">${escapeHTML(results)}</span>
        </div>
      </div>
    `;
  }).join('');

  return `
    <div class="msg-poll-card ${isClosed ? 'poll-closed' : ''}" data-msg-id="${escapeHTML(messageId || '')}" data-closed="${isClosed ? 'true' : 'false'}" data-multiple="${isMultiple ? 'true' : 'false'}" data-selectable-count="${Number(poll.selectable_count) || 1}">
      <div class="poll-question">${escapeHTML(poll.question)}</div>
      <div class="poll-options">${optionsHTML}</div>
      <div class="poll-footer">
        <span>${totalVotes} ${totalVotes === 1 ? 'voto' : 'votos'}${isMultiple ? ' • Opción múltiple' : ''}</span>
        ${closeAt ? `<span class="poll-timer" data-close-at="${Number(poll.close_at_unix) || 0}">Cierra: ${escapeHTML(closeAt)}</span>` : ''}
        ${isClosed ? `<span class="poll-closed-badge">Encuesta cerrada</span>` : ''}
        ${canViewVoters ? `<button type="button" class="poll-voters-btn" data-voters-poll="${escapeHTML(messageId || '')}" title="Ver votantes por opción">Ver votantes</button>` : ''}
        ${canClose ? `<button type="button" class="poll-close-btn" data-close-poll="${escapeHTML(messageId || '')}">Cerrar encuesta</button>` : ''}
      </div>
    </div>
  `;
}

async function handleVotePoll(messageId, optionId) {
  if (!messageId || optionId === undefined) return;
  const currentPoll = getCachedPoll(messageId);
  if (currentPoll && currentPoll.is_closed) return; // B6: encuestas cerradas no votan
  const targetId = String(optionId);
  let nextSelected;
  if (currentPoll) {
    const chosenIds = (currentPoll.options || [])
      .filter(opt => Boolean(opt && opt.chosen))
      .map(opt => (opt.id !== undefined && opt.id !== null ? String(opt.id) : String(opt.text || '')))
      .filter(Boolean);
    const selectableCount = Math.max(1, Number(currentPoll.selectable_count) || 1);
    const isMultiple = selectableCount > 1 || Boolean(currentPoll.allow_multiple);
    const isQuiz = Boolean(currentPoll.is_quiz);
    const allowRetract = Boolean(currentPoll.allow_retract);
    const isChosen = chosenIds.includes(targetId);

    if (isMultiple) {
      if (isChosen) {
        nextSelected = chosenIds.filter(id => id !== targetId);
        if (nextSelected.length === 0 && isQuiz) return;
      } else {
        if (chosenIds.length >= selectableCount) {
          showNotice(`Solo puedes seleccionar hasta ${selectableCount} opciones`, true);
          return;
        }
        nextSelected = [...chosenIds, targetId];
      }
    } else if (isChosen) {
      if (!isQuiz && allowRetract) {
        nextSelected = [];
      } else {
        return;
      }
    } else {
      nextSelected = [targetId];
    }
  } else {
    nextSelected = [targetId];
  }
  try {
    const res = await window.conduitAPI.sendVote(messageId, nextSelected);
    if (res && res.poll) {
      applyPollUpdateLocally(messageId, res.poll);
    }
  } catch (err) {
    console.error('Error votando en encuesta:', err);
    const errText = String((err && err.message) || err || '');
    if (/cerrada/i.test(errText)) {
      showNotice('La encuesta está cerrada', true);
    } else if (/retirar|seleccionar hasta/i.test(errText)) {
      showNotice(errText, true);
    }
  }
}

function applyPollUpdateLocally(messageId, poll) {
  if (!poll) return;
  if (state.messageCache && typeof state.messageCache.forEach === 'function') {
    state.messageCache.forEach(entry => {
      const msgs = (entry && entry.messages) || [];
      const m = msgs.find(x => x && (x.id === messageId || x.remote_message_id === messageId));
      if (m) m.poll = poll;
    });
  }
  updatePollInDOM(messageId, poll);
}

function updatePollInDOM(messageId, poll) {
  if (!el.messagesContainer || !poll) return;
  const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${cssEscapeId(messageId)}"]`);
  if (!row) return;
  const existingCard = row.querySelector('.msg-poll-card');
  if (existingCard) {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = renderPollHTML(poll, messageId);
    const newCard = wrapper.firstElementChild;
    existingCard.replaceWith(newCard);
    attachPollListeners(newCard, messageId);
  }
}

function attachPollListeners(card, messageId) {
  if (!card) return;
  const closed = card.dataset && card.dataset.closed === 'true';
  const optionRows = card.querySelectorAll ? card.querySelectorAll('.poll-option-row') : [];
  optionRows.forEach(optRow => {
    if (!closed) {
      optRow.addEventListener('click', (e) => {
        if (e && e.target && e.target.closest && e.target.closest('.poll-voters-btn')) return;
        if (closed || (card.dataset && card.dataset.closed === 'true')) return;
        const optId = optRow.dataset.optId;
        if (optId !== undefined) handleVotePoll(messageId, optId);
      });
    }
    const votersBtn = optRow.querySelector ? optRow.querySelector('.poll-voters-btn') : null;
    if (votersBtn) {
      votersBtn.addEventListener('click', (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        window.openPollVoters(messageId, optRow.dataset.optId);
      });
    }
  });
  const closeBtn = card.querySelector ? card.querySelector('.poll-close-btn') : null;
  if (closeBtn) {
    closeBtn.addEventListener('click', (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      window.closePollFromUI(messageId);
    });
  }
  const votersPollBtn = card.querySelector ? card.querySelector('.poll-voters-btn[data-voters-poll]') : null;
  if (votersPollBtn) {
    votersPollBtn.addEventListener('click', (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      window.openPollVoters(messageId);
    });
  }
}

// Cierra una encuesta propia en el proveedor y actualiza la tarjeta.
window.closePollFromUI = async (messageId) => {
  if (!messageId || !window.conduitAPI || typeof window.conduitAPI.closePoll !== 'function') return null;
  try {
    const res = await window.conduitAPI.closePoll(messageId);
    const poll = res && res.poll;
    if (poll) applyPollUpdateLocally(messageId, poll);
    return poll || null;
  } catch (err) {
    showNotice('No se pudo cerrar la encuesta: ' + (err.message || err), true);
    return null;
  }
};

function isRawVoterIdentifier(value, userId) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  if (userId !== undefined && trimmed === String(userId || '').trim()) return true;
  if (trimmed.toLowerCase() === 'me') return true;
  if (trimmed.includes('@')) return true;
  if (/^u\d+$/i.test(trimmed)) return true;
  return /^[\d+\-()\s]+$/.test(trimmed) && /\d/.test(trimmed);
}

function voterLookupKeys(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ids: new Set(), phones: new Set() };
  const ids = new Set([trimmed]);
  const phones = new Set();
  if (trimmed.includes('@')) {
    const at = trimmed.indexOf('@');
    let user = trimmed.slice(0, at);
    const domain = trimmed.slice(at);
    const colon = user.indexOf(':');
    if (colon > 0) {
      user = user.slice(0, colon);
      ids.add(user + domain);
    }
    ids.add(user);
    if (/^\d{7,}$/.test(user)) {
      phones.add(user);
      ids.add(user + '@s.whatsapp.net');
    }
  } else if (/^u\d+$/i.test(trimmed)) {
    const digits = trimmed.slice(1);
    ids.add('u' + digits);
    ids.add(digits);
  } else {
    const stripped = trimmed.replace(/[+\-()\s]/g, '');
    if (/^\d{7,}$/.test(stripped)) {
      phones.add(stripped);
      ids.add(stripped);
      ids.add(stripped + '@s.whatsapp.net');
      ids.add('u' + stripped);
    }
  }
  return { ids, phones };
}

function resolveVoterDisplayName(voter) {
  const rawObj = typeof voter === 'string'
    ? { user_id: voter, display_name: voter }
    : (voter || {});
  const userId = String(rawObj.user_id || '').trim();
  const displayName = String(rawObj.display_name || '').trim();
  if (userId.toLowerCase() === 'me' || displayName.toLowerCase() === 'me') {
    return 'Tú';
  }
  const keyA = voterLookupKeys(userId);
  const keyB = displayName && displayName !== userId ? voterLookupKeys(displayName) : { ids: new Set(), phones: new Set() };
  const ids = new Set([...keyA.ids, ...keyB.ids]);
  const phones = new Set([...keyA.phones, ...keyB.phones]);
  const contacts = Array.isArray(state.contacts) ? state.contacts : [];
  for (const contact of contacts) {
    if (!contact) continue;
    const cName = String(contact.display_name || '').trim();
    if (isRawVoterIdentifier(cName, '')) continue;
    const cPhone = String(contact.phone || '').replace(/\D+/g, '');
    if (cPhone && phones.has(cPhone)) return cName;
    const channels = Array.isArray(contact.channels) ? contact.channels : [];
    for (const ch of channels) {
      if (!ch) continue;
      const chKeys = voterLookupKeys(ch.remote_id || '');
      for (const k of chKeys.ids) {
        if (ids.has(k)) return cName;
      }
      for (const p of chKeys.phones) {
        if (phones.has(p)) return cName;
      }
    }
  }
  if (displayName) return displayName;
  return userId || 'Votante';
}

function normalizeVoterList(rawList) {
  const seen = new Set();
  const out = [];
  (Array.isArray(rawList) ? rawList : []).forEach(item => {
    const raw = typeof item === 'string' ? { user_id: item, display_name: item } : (item || {});
    const userId = String(raw.user_id || '').trim();
    const displayName = resolveVoterDisplayName(raw);
    const key = (userId || displayName).toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      user_id: userId,
      display_name: displayName,
      voted_at_unix: raw.voted_at_unix || 0
    });
  });
  return out;
}

// Modal de votantes de una encuesta: agrupa los votantes por cada opción
// usando nombres de contacto cuando están disponibles.
window.openPollVoters = async (messageId, optionId) => {
  if (!messageId || !window.conduitAPI || typeof window.conduitAPI.getPollVoters !== 'function') return null;
  const poll = getCachedPoll(messageId);
  const question = (poll && poll.question) || '';
  const hasExplicitOption = optionId !== undefined && optionId !== null && String(optionId) !== '';

  if (hasExplicitOption) {
    try {
      const optKey = String(optionId);
      const res = await window.conduitAPI.getPollVoters(messageId, optKey, 50);
      const voters = normalizeVoterList((res && res.voters) || []);
      const opt = poll && Array.isArray(poll.options)
        ? poll.options.find(o => String(o.id !== undefined && o.id !== null ? o.id : (o.text || '')) === optKey)
        : null;
      const groups = [{
        optionId: optKey,
        text: opt ? String(opt.text || optKey) : 'Opción',
        voteCount: opt ? (Number(opt.vote_count) || voters.length) : voters.length,
        voters
      }];
      state.pollVoters = { messageId, optionId: optKey, question, groups, voters, loading: false, open: true };
      renderPollVotersModal();
      return voters;
    } catch (err) {
      showNotice('No se pudieron obtener los votantes: ' + (err.message || err), true);
      return null;
    }
  }

  state.pollVoters = { messageId, optionId: '', question, groups: [], voters: [], loading: true, open: true };
  renderPollVotersModal();

  try {
    let groups = [];
    if (poll && Array.isArray(poll.options) && poll.options.length > 0) {
      const settled = await Promise.allSettled(poll.options.map(async (opt) => {
        const optKey = String(opt.id !== undefined && opt.id !== null ? opt.id : (opt.text || ''));
        const voteCount = Number(opt.vote_count) || 0;
        let fetched = [];
        if (voteCount > 0) {
          const res = await window.conduitAPI.getPollVoters(messageId, optKey, 50);
          fetched = (res && res.voters) || [];
        }
        if (fetched.length === 0 && Array.isArray(opt.voters) && opt.voters.length > 0) {
          fetched = opt.voters.map(v => (typeof v === 'string' ? { user_id: v, display_name: v } : v));
        }
        return {
          optionId: optKey,
          text: String(opt.text || optKey),
          voteCount: voteCount || fetched.length,
          voters: normalizeVoterList(fetched)
        };
      }));
      groups = settled.map((entry, idx) => {
        if (entry.status === 'fulfilled') return entry.value;
        const opt = poll.options[idx];
        const fallback = opt && Array.isArray(opt.voters) ? opt.voters : [];
        return {
          optionId: String(opt.id !== undefined && opt.id !== null ? opt.id : (opt.text || '')),
          text: String((opt && opt.text) || ''),
          voteCount: Number((opt && opt.vote_count) || fallback.length),
          voters: normalizeVoterList(fallback)
        };
      });
    } else {
      const res = await window.conduitAPI.getPollVoters(messageId, '', 50);
      const voters = normalizeVoterList((res && res.voters) || []);
      groups = [{ optionId: '', text: 'Votantes', voteCount: voters.length, voters }];
    }
    const flatVoters = groups.reduce((acc, g) => acc.concat(g.voters), []);
    state.pollVoters = { messageId, optionId: '', question, groups, voters: flatVoters, loading: false, open: true };
    renderPollVotersModal();
    return flatVoters;
  } catch (err) {
    state.pollVoters = { messageId, optionId: '', question, groups: [], voters: [], loading: false, open: false };
    renderPollVotersModal();
    showNotice('No se pudieron obtener los votantes: ' + (err.message || err), true);
    return null;
  }
};

function renderPollVotersModal() {
  const info = state.pollVoters;
  let modal = document.getElementById('poll-voters-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'poll-voters-modal';
    modal.className = 'poll-modal-overlay hidden';
    document.body.appendChild(modal);
  }
  if (!info || !info.open) {
    modal.classList.add('hidden');
    modal.innerHTML = '';
    return;
  }
  const subtitleHTML = info.question
    ? `<p class="poll-modal-subtitle">${escapeHTML(info.question)}</p>`
    : '';
  let bodyHTML = '';
  if (info.loading) {
    bodyHTML = '<div class="poll-voters-empty">Cargando votantes...</div>';
  } else {
    const groups = Array.isArray(info.groups) && info.groups.length > 0
      ? info.groups
      : (Array.isArray(info.voters) && info.voters.length > 0
        ? [{ optionId: info.optionId || '', text: 'Votantes', voteCount: info.voters.length, voters: info.voters }]
        : []);
    if (groups.length === 0) {
      bodyHTML = '<ul class="poll-voters-list"><li class="poll-voters-empty">Todavía no hay votantes registrados.</li></ul>';
    } else {
      bodyHTML = `<div class="poll-voters-groups">${groups.map(group => {
        const voters = Array.isArray(group.voters) ? group.voters : [];
        const count = Number(group.voteCount) || voters.length;
        const items = voters.map(v => `<li>${escapeHTML(v.display_name || v.user_id || 'Votante')}</li>`).join('');
        return `
          <section class="poll-voters-group" data-voters-group="${escapeHTML(group.optionId || '')}">
            <div class="poll-voters-group-header">
              <span class="poll-voters-group-title">${escapeHTML(group.text || 'Opción')}</span>
              <span class="poll-voters-group-count">${count} ${count === 1 ? 'voto' : 'votos'}</span>
            </div>
            <ul class="poll-voters-list">${items || '<li class="poll-voters-empty">Sin votos</li>'}</ul>
          </section>`;
      }).join('')}</div>`;
    }
  }
  modal.innerHTML = `
    <div class="poll-modal" role="dialog" aria-label="Votantes de la encuesta">
      <div class="poll-modal-header">
        <h4>Votantes</h4>
        <button type="button" class="icon-btn" data-close-voters-modal="1"><i class="fa-solid fa-xmark"></i></button>
      </div>
      ${subtitleHTML}
      ${bodyHTML}
    </div>`;
  modal.classList.remove('hidden');
  const closeBtn = modal.querySelector('[data-close-voters-modal]');
  if (closeBtn) closeBtn.addEventListener('click', () => window.closePollVotersModal());
  modal.onclick = (e) => {
    if (e && e.target === modal) window.closePollVotersModal();
  };
}

window.closePollVotersModal = () => {
  if (state.pollVoters) state.pollVoters.open = false;
  renderPollVotersModal();
};

// Modal para crear una encuesta o quiz (se ofrece cuando el plugin declara poll_create).
window.openCreatePollModal = () => {
  const conv = state.conversations.find(c => c.id === state.activeConversationId);
  if (!conv || !providerSupportsPollCreate(conv)) return null;
  state.createPoll = { open: true, error: '' };
  renderCreatePollModal();
  return state.createPoll;
};

window.closeCreatePollModal = () => {
  state.createPoll = { open: false, error: '' };
  renderCreatePollModal();
};

function renderCreatePollModal() {
  const info = state.createPoll;
  let modal = document.getElementById('create-poll-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'create-poll-modal';
    modal.className = 'poll-modal-overlay hidden';
    document.body.appendChild(modal);
  }
  if (!info || !info.open) {
    modal.classList.add('hidden');
    modal.innerHTML = '';
    return;
  }
  modal.innerHTML = `
    <div class="poll-modal" role="dialog" aria-label="Crear encuesta">
      <div class="poll-modal-header">
        <h4>Crear encuesta</h4>
        <button type="button" class="icon-btn" data-close-poll-modal="1"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <label class="poll-field"><span>Pregunta</span><input type="text" id="poll-question-input" maxlength="255" placeholder="¿Qué querés preguntar?" /></label>
      <label class="poll-field"><span>Opciones (una por línea)</span><textarea id="poll-options-input" rows="4" placeholder="Opción 1&#10;Opción 2"></textarea></label>
      <label class="poll-check"><input type="checkbox" id="poll-multiple-input" /> Permitir varias opciones</label>
      <label class="poll-check"><input type="checkbox" id="poll-anonymous-input" /> Anónima</label>
      <label class="poll-check"><input type="checkbox" id="poll-quiz-input" /> Modo quiz</label>
      <label class="poll-field"><span>Respuesta correcta (número de opción, 1-based; opcional)</span><input type="number" id="poll-correct-input" min="1" /></label>
      <label class="poll-field"><span>Explicación del quiz (opcional)</span><input type="text" id="poll-explanation-input" maxlength="200" /></label>
      <label class="poll-field"><span>Cerrar automáticamente (minutos, 0 = sin temporizador)</span><input type="number" id="poll-timer-input" min="0" value="0" /></label>
      <label class="poll-check"><input type="checkbox" id="poll-retract-input" checked /> Permitir retirar el voto</label>
      <p class="poll-modal-error" id="poll-create-error"></p>
      <div class="poll-modal-actions">
        <button type="button" class="btn-card btn-secondary" data-close-poll-modal="1">Cancelar</button>
        <button type="button" class="btn-card btn-primary" id="poll-create-submit">Crear encuesta</button>
      </div>
    </div>`;
  modal.classList.remove('hidden');
  modal.querySelectorAll('[data-close-poll-modal]').forEach(btn => btn.addEventListener('click', () => window.closeCreatePollModal()));
  const submit = modal.querySelector('#poll-create-submit');
  if (submit) submit.addEventListener('click', () => window.submitCreatePoll());
  const errEl = modal.querySelector('#poll-create-error');
  if (errEl && info.error) errEl.textContent = info.error;
}

window.submitCreatePoll = async () => {
  const info = state.createPoll;
  if (!info || !info.open) return null;
  const val = (id) => {
    const node = document.getElementById(id);
    return node ? String(node.value === undefined ? '' : node.value) : '';
  };
  const checked = (id) => {
    const node = document.getElementById(id);
    return node ? Boolean(node.checked) : false;
  };
  const question = val('poll-question-input').trim();
  const options = val('poll-options-input').split(/\r?\n/).map(o => o.trim()).filter(Boolean);
  const multiple = checked('poll-multiple-input');
  const isQuiz = checked('poll-quiz-input');
  const correctRaw = parseInt(val('poll-correct-input'), 10);
  const correctIds = isQuiz && correctRaw > 0 ? [String(correctRaw - 1)] : [];
  const timerMinutes = parseInt(val('poll-timer-input'), 10) || 0;
  const closeAt = timerMinutes > 0 ? Math.floor(Date.now() / 1000) + timerMinutes * 60 : 0;
  const selectableCount = multiple ? options.length : 1;

  if (!question) { state.createPoll.error = 'La pregunta es obligatoria'; renderCreatePollModal(); return null; }
  if (options.length < 2) { state.createPoll.error = 'Agregá al menos dos opciones'; renderCreatePollModal(); return null; }
  if (isQuiz && correctIds.length === 0) { state.createPoll.error = 'Elegí la opción correcta del quiz'; renderCreatePollModal(); return null; }

  try {
    const res = await window.conduitAPI.sendPoll(
      state.activeConversationId, question, options, selectableCount,
      checked('poll-anonymous-input'), isQuiz, correctIds, val('poll-explanation-input').trim(),
      closeAt, checked('poll-retract-input'), false, false, ''
    );
    window.closeCreatePollModal();
    const sent = res && res.id ? res : (res && res.message);
    if (sent && state.activeConversationId) {
      await selectConversation(state.activeConversationId);
    }
    return res;
  } catch (err) {
    state.createPoll.error = 'No se pudo crear la encuesta: ' + (err.message || err);
    renderCreatePollModal();
    return null;
  }
};

// ==========================================================================
// Interactive Buttons Management (Inline Keyboards & Quick Replies)
// ==========================================================================

function renderButtonsHTML(buttonRows, messageId) {
  if (!buttonRows || buttonRows.length === 0) return '';
  const rowsHTML = buttonRows.map(row => {
    const btnsHTML = (row.buttons || []).map(btn => {
      const isUrl = btn.type === 'url' && btn.url;
      const icon = isUrl ? '<i class="fa-solid fa-arrow-up-right-from-square"></i>' : '';
      return `
        <button class="interactive-btn ${isUrl ? 'url-btn' : ''}" 
                data-msg-id="${escapeHTML(messageId || '')}" 
                data-btn-id="${escapeHTML(btn.id || '')}"
                data-btn-type="${escapeHTML(btn.type || 'callback')}"
                data-btn-text="${escapeHTML(btn.text || '')}"
                ${isUrl ? `data-url="${escapeHTML(btn.url)}"` : ''}>
          <span>${escapeHTML(btn.text)}</span>
          ${icon}
        </button>
      `;
    }).join('');
    return `<div class="msg-button-row">${btnsHTML}</div>`;
  }).join('');

  return `<div class="msg-buttons-grid" data-msg-id="${escapeHTML(messageId || '')}">${rowsHTML}</div>`;
}

async function handleClickButton(messageId, buttonId, buttonText, buttonType, url) {
  if (buttonType === 'url' && url) {
    if (window.conduitAPI && typeof window.conduitAPI.openPath === 'function') {
      window.conduitAPI.openPath(url);
    } else {
      window.open(url, '_blank');
    }
    return;
  }

  if (!messageId || !buttonId) return;
  try {
    const res = await window.conduitAPI.clickButton(messageId, buttonId, buttonText);
    if (res && res.feedback_message) {
      if (res.is_alert) {
        alert(res.feedback_message);
      } else {
        console.log('Bot feedback:', res.feedback_message);
      }
    }
    if (res && res.url) {
      if (window.conduitAPI && typeof window.conduitAPI.openPath === 'function') {
        window.conduitAPI.openPath(res.url);
      } else {
        window.open(res.url, '_blank');
      }
    }
  } catch (err) {
    console.error('Error al clickear botón interactivo:', err);
  }
}

function attachButtonListeners(grid, messageId) {
  if (!grid) return;
  const btns = grid.querySelectorAll ? grid.querySelectorAll('.interactive-btn') : [];
  btns.forEach(btn => {
    btn.addEventListener('click', () => {
      const bId = btn.dataset.btnId;
      const bText = btn.dataset.btnText;
      const bType = btn.dataset.btnType;
      const bUrl = btn.dataset.url;
      handleClickButton(messageId, bId, bText, bType, bUrl);
    });
  });
}

// ==========================================================================
// Message Editing & Deletion Management
// ==========================================================================

function startEditMessage(msg) {
  if (!msg) return;
  state.activeEditMessage = { id: msg.id, body: msg.body || '' };
  if (el.composerEditPreview) {
    if (el.editPreviewText) el.editPreviewText.textContent = msg.body || '';
    el.composerEditPreview.classList.remove('hidden');
  }
  if (el.messageInput) {
    el.messageInput.value = msg.body || '';
    resizeMessageInput();
    el.messageInput.focus();
  }
  clearReply();
}

function cancelEditMessage() {
  state.activeEditMessage = null;
  if (el.composerEditPreview) {
    el.composerEditPreview.classList.add('hidden');
    if (el.editPreviewText) el.editPreviewText.textContent = '';
  }
  if (el.messageInput) {
    el.messageInput.value = '';
    resizeMessageInput();
  }
}

async function handleDeleteMessage(messageId, forEveryone = true) {
  if (!messageId) return;
  // "Para todos" sólo aplica a mensajes propios; "para mí" acepta cualquiera.
  if (forEveryone && el.messagesContainer) {
    const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${messageId}"]`);
    if (row && (row.classList.contains('incoming') || !row.querySelector('.btn-action-delete'))) {
      console.warn('Operación rechazada: no puedes eliminar para todos un mensaje de otro remitente.', messageId);
      return;
    }
  }
  if (forEveryone && state.messageCache && state.messageCache.has(state.activeConversationId)) {
    const cached = state.messageCache.get(state.activeConversationId);
    if (cached && cached.messages) {
      const msg = cached.messages.find(m => m.id === messageId || m.remote_message_id === messageId);
      if (msg) {
        const isOutgoing = msg.sender_type === 'USER' || msg.sender_type === 'OUTGOING' || msg.sender_type === 'me';
        if (!isOutgoing) {
          console.warn('Operación rechazada: no puedes eliminar para todos un mensaje de otro remitente.', messageId);
          return;
        }
      }
    }
  }
  try {
    await window.conduitAPI.deleteMessage(messageId, forEveryone);
    removeMessageFromDOM(messageId);
    if (state.messageCache && state.messageCache.has(state.activeConversationId)) {
      const cached = state.messageCache.get(state.activeConversationId);
      if (cached && cached.messages) {
        cached.messages = cached.messages.filter(m => m.id !== messageId && m.remote_message_id !== messageId);
      }
    }
    updatePinnedBanner();
  } catch (err) {
    console.error('Error eliminando mensaje:', err);
  }
}

async function handlePinMessage(messageId, pinned) {
  if (!messageId) return;
  try {
    await window.conduitAPI.pinMessage(messageId, pinned);
    let targetMsg = null;
    if (state.messageCache && state.messageCache.has(state.activeConversationId)) {
      const cached = state.messageCache.get(state.activeConversationId);
      if (cached && cached.messages) {
        const m = cached.messages.find(x => x.id === messageId || x.remote_message_id === messageId);
        if (m) {
          m.is_pinned = pinned;
          targetMsg = m;
        }
      }
    }
    if (state.activeConversationId) {
      let list = state.pinnedMessages.get(state.activeConversationId) || [];
      if (pinned) {
        const idx = list.findIndex(x => (x.id && messageId && x.id === messageId) || (x.remote_message_id && messageId && x.remote_message_id === messageId));
        if (idx >= 0) {
          list[idx] = { ...list[idx], is_pinned: true };
        } else {
          list.push(targetMsg || { id: messageId, is_pinned: true });
        }
      } else {
        list = list.filter(x => (x.id ? x.id !== messageId : true) && (x.remote_message_id ? x.remote_message_id !== messageId : true));
      }
      state.pinnedMessages.set(state.activeConversationId, list);
    }
    updateMessagePinnedInDOM(messageId, pinned);
    updatePinnedBanner();
  } catch (err) {
    console.error('Error fijando mensaje:', err);
  }
}

function updateMessagePinnedInDOM(messageId, pinned) {
  if (!el.messagesContainer) return;
  const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${messageId}"]`);
  if (!row) return;
  const bubble = row.querySelector('.message-bubble');
  if (!bubble) return;
  let indicator = bubble.querySelector('.msg-pinned-indicator');
  if (pinned) {
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.className = 'msg-pinned-indicator';
      indicator.innerHTML = '<i class="fa-solid fa-thumbtack"></i> Fijado';
      if (typeof bubble.prepend === 'function') {
        bubble.prepend(indicator);
      } else if (typeof bubble.insertBefore === 'function' && bubble.firstChild) {
        bubble.insertBefore(indicator, bubble.firstChild);
      } else {
        bubble.appendChild(indicator);
      }
    }
  } else if (indicator) {
    if (typeof indicator.remove === 'function') {
      indicator.remove();
    } else if (indicator.parentNode && typeof indicator.parentNode.removeChild === 'function') {
      indicator.parentNode.removeChild(indicator);
    }
  }
  const btnPin = row.querySelector('.btn-action-pin');
  if (btnPin) {
    btnPin.title = pinned ? 'Desfijar' : 'Fijar';
    const icon = btnPin.querySelector('i');
    if (icon) {
      if (pinned) icon.classList.add('pinned-active');
      else icon.classList.remove('pinned-active');
    }
  }
}

function updatePinnedBanner() {
  if (!el.pinnedMessageBanner || !el.pinnedBannerText) return;
  if (!state.activeConversationId) {
    el.pinnedMessageBanner.classList.add('hidden');
    return;
  }

  let pinnedMsg = null;
  const pinnedList = state.pinnedMessages && state.pinnedMessages.get(state.activeConversationId);
  if (Array.isArray(pinnedList) && pinnedList.length > 0) {
    pinnedMsg = pinnedList[pinnedList.length - 1];
  } else if (state.messageCache && state.messageCache.has(state.activeConversationId)) {
    const cached = state.messageCache.get(state.activeConversationId);
    pinnedMsg = cached && cached.messages ? cached.messages.slice().reverse().find(m => m.is_pinned) : null;
  }

  if (!pinnedMsg) {
    el.pinnedMessageBanner.classList.add('hidden');
    return;
  }

  let bannerText = '';
  if (pinnedMsg.poll && pinnedMsg.poll.question) {
    bannerText = pinnedMsg.poll.question;
  } else if (pinnedMsg.body) {
    bannerText = pinnedMsg.body;
  } else if (pinnedMsg.location) {
    bannerText = 'Ubicación compartida';
  } else if (pinnedMsg.shared_contact) {
    bannerText = 'Contacto compartido';
  } else {
    bannerText = 'Archivo adjunto';
  }

  el.pinnedBannerText.textContent = bannerText;
  el.pinnedMessageBanner.classList.remove('hidden');

  if (el.pinnedBannerContent) {
    el.pinnedBannerContent.onclick = () => {
      const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${pinnedMsg.id}"]`);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    };
  }

  if (el.btnUnpinBanner) {
    el.btnUnpinBanner.onclick = (e) => {
      e.stopPropagation();
      handlePinMessage(pinnedMsg.id, false);
    };
  }
}

function removeMessageFromDOM(messageId) {
  if (!el.messagesContainer || !messageId) return;
  const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${messageId}"]`)
    || el.messagesContainer.querySelector(`.message-row[data-remote-id="${messageId}"]`);
  if (!row) return;
  if (typeof row.remove === 'function') {
    row.remove();
  } else if (row.parentNode && typeof row.parentNode.removeChild === 'function') {
    row.parentNode.removeChild(row);
  } else if (el.messagesContainer.children) {
    const idx = el.messagesContainer.children.indexOf(row);
    if (idx >= 0) el.messagesContainer.children.splice(idx, 1);
  }
}

function updateMessageInDOM(updatedMsg) {
  if (!el.messagesContainer || !updatedMsg) return;
  const row = (updatedMsg.id && el.messagesContainer.querySelector(`.message-row[data-msg-id="${updatedMsg.id}"]`))
    || (updatedMsg.remote_message_id && el.messagesContainer.querySelector(`.message-row[data-remote-id="${updatedMsg.remote_message_id}"]`));
  if (!row) return;
  if (updatedMsg.id && !row.dataset.msgId) {
    row.dataset.msgId = updatedMsg.id;
  }
  if (updatedMsg.remote_message_id && !row.dataset.remoteId) {
    row.dataset.remoteId = updatedMsg.remote_message_id;
  }
  applyAttachmentsToRow(updatedMsg.id || (row.dataset ? row.dataset.msgId : ''), updatedMsg.attachments);
  const bodyEl = row.querySelector('.msg-body');
  if (bodyEl) bodyEl.innerHTML = renderMessageBodyHTML(updatedMsg);
  const metaEl = row.querySelector('.msg-meta');
  if (metaEl && updatedMsg.is_edited && !metaEl.querySelector('.msg-edited-badge')) {
    const badge = document.createElement('span');
    badge.className = 'msg-edited-badge';
    badge.textContent = '(editado)';
    metaEl.prepend(badge);
  }
  // En entornos simulados donde el DOM no parsea hijos reales en row.innerHTML:
  if (row._html) {
    if (updatedMsg.body !== undefined) {
      row._html = row._html.replace(/<div class="msg-body[^"]*">[\s\S]*?<\/div>/, `<div class="msg-body">${renderMessageBodyHTML(updatedMsg)}</div>`);
    }
    if (updatedMsg.is_edited && !row._html.includes('msg-edited-badge')) {
      row._html = row._html.replace(/<div class="msg-meta">/, `<div class="msg-meta"><span class="msg-edited-badge">(editado)</span>`);
    }
  }
}

// ==========================================================================
// Composer Attachments (attach, drag & drop, paste and previews)
// ==========================================================================

// MIME por extensión: el core deriva el MIME si se omite, pero mandarlo explícito
// permite clasificar el adjunto antes de enviarlo (imagen, audio, video, documento).
const MIME_BY_EXTENSION = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  heic: 'image/heic',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aac: 'audio/aac',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  weba: 'audio/webm',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

let nextAttachmentId = 1;

function getFileExtension(fileName) {
  const name = String(fileName || '');
  const index = name.lastIndexOf('.');
  if (index < 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

function detectMimeType(fileName) {
  return MIME_BY_EXTENSION[getFileExtension(fileName)] || 'application/octet-stream';
}

// Clasificación usada solo para la UI: el core vuelve a clasificar al persistir.
function classifyAttachmentType(mime) {
  const value = String(mime || '').toLowerCase();
  if (value.startsWith('image/')) return 'image';
  if (value.startsWith('audio/')) return 'audio';
  if (value.startsWith('video/')) return 'video';
  return 'document';
}

function attachmentIconClass(kind) {
  if (kind === 'image') return 'fa-solid fa-file-image';
  if (kind === 'audio') return 'fa-solid fa-file-audio';
  if (kind === 'video') return 'fa-solid fa-file-video';
  return 'fa-solid fa-file-lines';
}

function getPendingAttachments() {
  return state.pendingAttachments.map(att => ({ ...att }));
}

function addPendingAttachment(file) {
  if (!file || !file.path) return null;
  const name = file.name || String(file.path).split(/[\\/]/).pop();
  const attachment = {
    id: nextAttachmentId++,
    path: file.path,
    name,
    size: Number(file.size) || 0,
    mime: file.mime || detectMimeType(name)
  };
  state.pendingAttachments.push(attachment);
  renderPendingAttachments();
  return attachment;
}

function removePendingAttachment(id) {
  const index = state.pendingAttachments.findIndex(att => att.id === id);
  if (index < 0) return false;
  state.pendingAttachments.splice(index, 1);
  renderPendingAttachments();
  return true;
}

function clearPendingAttachments() {
  state.pendingAttachments = [];
  renderPendingAttachments();
}

function buildAttachmentChip(attachment) {
  const chip = document.createElement('div');
  chip.className = 'composer-attachment-chip';
  const kind = classifyAttachmentType(attachment.mime);
  const thumbnail = kind === 'image'
    ? `<img class="composer-attachment-thumb" src="local-media://${encodeURIComponent(attachment.path)}" alt="${escapeHTML(attachment.name)}" />`
    : `<span class="composer-attachment-icon"><i class="${attachmentIconClass(kind)}"></i></span>`;

  chip.innerHTML = `
    ${thumbnail}
    <span class="composer-attachment-info">
      <span class="composer-attachment-name">${escapeHTML(attachment.name)}</span>
      <span class="composer-attachment-size">${formatFileSize(attachment.size)}</span>
    </span>
    <button class="composer-attachment-remove" type="button" title="Remove attachment"><i class="fa-solid fa-xmark"></i></button>
  `;

  const removeBtn = chip.querySelector ? chip.querySelector('.composer-attachment-remove') : null;
  if (removeBtn) {
    removeBtn.addEventListener('click', () => removePendingAttachment(attachment.id));
  }
  return chip;
}

function renderPendingAttachments() {
  const container = el.composerAttachments;
  if (!container) return;
  container.innerHTML = '';
  container.classList.toggle('hidden', state.pendingAttachments.length === 0);
  state.pendingAttachments.forEach(att => container.appendChild(buildAttachmentChip(att)));
}

// The desktop shell removed File.path: the renderer must resolve it through webUtils.
function resolveFilePath(file) {
  if (!file) return '';
  try {
    if (window.conduitAPI && typeof window.conduitAPI.getPathForFile === 'function') {
      const resolved = window.conduitAPI.getPathForFile(file);
      if (resolved) return resolved;
    }
  } catch (err) {
    console.warn('Could not resolve the filesystem path for a dropped file:', err);
  }
  return file.path || '';
}

function extensionForMime(mime) {
  const value = String(mime || '').toLowerCase();
  const extension = Object.keys(MIME_BY_EXTENSION).find(ext => MIME_BY_EXTENSION[ext] === value);
  return extension ? `.${extension}` : '.bin';
}

// Clipboard bitmaps have no filesystem path, so they are written to a temp file.
async function addFileWithoutPath(file) {
  const buffer = await file.arrayBuffer();
  const name = file.name || `pasted-${Date.now()}-${nextAttachmentId}${extensionForMime(file.type)}`;
  const filePath = await window.conduitAPI.saveTempAttachment(buffer, name);
  if (!filePath) return null;
  return addPendingAttachment({
    path: filePath,
    name,
    size: file.size || (buffer && buffer.byteLength) || 0,
    mime: file.type
  });
}

function extractFilesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return [];
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files);
  }
  const files = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item && item.kind === 'file' && typeof item.getAsFile === 'function') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

async function addFilesFromFileList(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    const filePath = resolveFilePath(file);
    if (filePath) {
      addPendingAttachment({ path: filePath, name: file.name, size: file.size, mime: file.type });
      continue;
    }
    try {
      await addFileWithoutPath(file);
    } catch (err) {
      console.error('Could not stage a pasted file:', err);
    }
  }
}

async function pickAttachmentsWithDialog() {
  try {
    const picked = await window.conduitAPI.pickFiles();
    (picked || []).forEach(file => addPendingAttachment(file));
  } catch (err) {
    console.error('Could not open the file picker:', err);
  }
}

// Enviar Mensaje
async function handleSendMessage() {
  // S4: el historial queda legible pero un grupo abandonado no acepta mensajes nuevos.
  const activeConv = findConversationById(state.activeConversationId);
  if (isConversationLeft(activeConv)) {
    updateComposerLeftState();
    return;
  }
  const body = el.messageInput.value.trim();

  // Si hay una edición activa, despachar edición en lugar de nuevo envío
  if (state.activeEditMessage) {
    const editId = state.activeEditMessage.id;
    cancelEditMessage();
    if (!body) return;
    try {
      const updatedMsg = await window.conduitAPI.editMessage(editId, body);
      if (updatedMsg) {
        if (state.messageCache && state.messageCache.has(state.activeConversationId)) {
          const cached = state.messageCache.get(state.activeConversationId);
          if (cached && cached.messages) {
            const idx = cached.messages.findIndex(m => m.id === editId);
            if (idx >= 0) cached.messages[idx] = updatedMsg;
          }
        }
        updateMessageInDOM(updatedMsg);
      }
    } catch (err) {
      alert(`Error editando mensaje: ${err.message}`);
    }
    return;
  }

  const attachments = getPendingAttachments();
  if ((!body && attachments.length === 0) || !state.activeConversationId) return;

  const targetChannel = el.channelSelect.value;
  const replyToId = state.activeReply ? state.activeReply.id : '';
  el.messageInput.value = '';
  resizeMessageInput();
  clearPendingAttachments();
  clearReply();

  try {
    const sentMsg = await window.conduitAPI.sendMessage(state.activeConversationId, body, targetChannel, replyToId, attachments);
    if (sentMsg) {
      clearDraftForConversation(state.activeConversationId);
      if (state.messageCache.has(state.activeConversationId)) {
        const cached = state.messageCache.get(state.activeConversationId);
        if (cached && cached.messages && !cached.messages.some(m => m.id === sentMsg.id)) {
          cached.messages.push(sentMsg);
        }
      }
      appendMessageBubble(sentMsg);
      scrollMessagesToBottom();
      if (sentMsg.status === 'failed') {
        showConnectionBanner('No se pudo enviar el mensaje (plugin desconectado o sin respuesta).');
      }

      // Mover inmediatamente la conversación al top de la lista
      const conv = state.conversations.find(c => c.id === state.activeConversationId);
      if (conv) {
        conv.last_message_at_unix = sentMsg.sent_at_unix || Math.floor(Date.now() / 1000);
        conv.last_message_preview = sentMsg.body;
        if (sentMsg.channel_id) {
          conv.active_channel_id = sentMsg.channel_id;
          updateChannelSelector(conv);
        }
        renderConversations();
      }
      loadConversations();
    }
  } catch (err) {
    alert(`Error enviando mensaje via conduitd: ${err.message}`);
  }
}

// Busca en el Identity Graph el contacto asociado a una cuenta del usuario
function findMyAccountContact(acc) {
  if (!state.contacts || state.contacts.length === 0) return null;
  const rawIdent = (acc && acc.identifier ? String(acc.identifier) : '').trim();
  const cleanIdent = rawIdent.replace(/[^0-9]/g, '');
  const digits = cleanIdent.length >= 7 ? cleanIdent.slice(-7) : cleanIdent;
  const normIdent = rawIdent.replace(/^@/, '').toLowerCase();
  const normLabel = (acc && acc.label ? String(acc.label) : '').trim().toLowerCase();
  const provider = acc && acc.provider ? String(acc.provider).toLowerCase() : '';

  let best = null;
  let bestScore = 0;

  for (const c of state.contacts) {
    let score = 0;
    const channels = c.channels || [];
    const hasProvider = provider && channels.some(ch => String(ch.provider || '').toLowerCase() === provider);

    if (digits) {
      const phoneDigits = (c.phone || '').replace(/[^0-9]/g, '');
      const chanDigitsMatch = channels.some(ch => (ch.remote_id || '').replace(/[^0-9]/g, '').includes(digits));
      if ((phoneDigits && phoneDigits.includes(digits)) || chanDigitsMatch) {
        score += 10;
      }
    }
    if (normIdent) {
      if ((c.email || '').toLowerCase() === normIdent) score += 10;
      if (channels.some(ch => {
        const rid = (ch.remote_id || '').replace(/^@/, '').toLowerCase();
        const hdl = (ch.handle || '').replace(/^@/, '').toLowerCase();
        return rid === normIdent || hdl === normIdent;
      })) {
        score += 10;
      }
    }
    if (score === 0 && normLabel && c.display_name) {
      const dn = c.display_name.toLowerCase();
      if (dn.includes(normLabel) || normLabel.includes(dn)) {
        score += 4;
      }
    }
    if (score === 0) continue;
    if (hasProvider) score += 5;
    if (c.avatar_url && c.avatar_url.trim() !== '') score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

// Cargar Cuentas (ZapZap inspired)
async function loadAccounts() {
  try {
    const accounts = await window.conduitAPI.listAccounts();
    state.accounts = accounts || [];
    invalidateAccountMapping();
    const hadAccountFilter = Boolean(state.activeAccountId);
    let resetAccountFilter = false;
    if (state.activeAccountId && !(state.accounts || []).some(acc => acc.id === state.activeAccountId)) {
      state.activeAccountId = null;
      resetAccountFilter = true;
    }
    renderAccountsSidebar();
    renderAccountsGrid();
    if (resetAccountFilter) setActiveSidebarPill(el.tabAllConvs);
    if (hadAccountFilter) renderConversations();
  } catch (err) {
    console.error('Error loadAccounts:', err);
  }
}

function renderAccountsSidebar() {
  el.accountsPills.innerHTML = '';
  const registeredProviders = new Set();

  state.accounts.forEach(acc => {
    const pill = document.createElement('div');
    pill.className = 'provider-pill';
    pill.title = `${acc.label || acc.id} (${acc.provider})`;

    const provInfo = getProviderByEnum(acc.provider);
    const iconClass = provInfo.icon;
    const provBadge = provInfo.badge;
    registeredProviders.add(provInfo.id);

    let accountAvatarUrl = '';
    const myContact = findMyAccountContact(acc);
    if (myContact && myContact.avatar_url) {
      accountAvatarUrl = myContact.avatar_url;
    }

    const avatarInner = getAvatarHTML(accountAvatarUrl, acc.label || acc.identifier || 'U');

    pill.innerHTML = `
      <div class="pill-marker"></div>
      <div class="provider-icon">
        ${avatarInner}
        <div class="provider-sub-badge ${provBadge}"${providerBadgeStyleAttr(provInfo)}><i class="${iconClass}"></i></div>
      </div>
    `;
    pill.onclick = () => {
      selectAccountFilter(acc, pill);
    };
    if (state.activeAccountId === acc.id) pill.classList.add('active');
    el.accountsPills.appendChild(pill);
  });

  // Renderizar chips de filtro dinámicos (solo los proveedores con cuenta registrada)
  renderDynamicFilterChips(registeredProviders);
}

// Cuenta dueña de una conversación: canal activo -> cuenta; si no hay canal,
// cae a la única cuenta del proveedor cuando es inequívoca. Se resuelve con un
// índice O(1) que se invalida cuando cambian contactos o cuentas.
let accountMappingIndex = { built: false, channelToAccount: new Map(), providerAccounts: new Map() };

function invalidateAccountMapping() {
  accountMappingIndex = { built: false, channelToAccount: new Map(), providerAccounts: new Map() };
}

function getAccountMappingIndex() {
  if (accountMappingIndex.built) return accountMappingIndex;
  const channelToAccount = new Map();
  for (const contact of (state.contacts || [])) {
    for (const ch of (contact.channels || [])) {
      if (ch && ch.id && ch.account_id) channelToAccount.set(String(ch.id), String(ch.account_id));
    }
  }
  const providerAccounts = new Map();
  for (const acc of (state.accounts || [])) {
    const key = providerKey(acc.provider);
    const list = providerAccounts.get(key) || [];
    list.push(String(acc.id || ''));
    providerAccounts.set(key, list);
  }
  accountMappingIndex = { built: true, channelToAccount, providerAccounts };
  return accountMappingIndex;
}

function conversationAccountId(conv) {
  if (!conv) return '';
  if (conv.account_id) return String(conv.account_id);
  const index = getAccountMappingIndex();
  const channelId = String(conv.active_channel_id || '');
  if (channelId) {
    const accountId = index.channelToAccount.get(channelId);
    if (accountId) return accountId;
  }
  const provider = providerKindOf(conv);
  const sameProvider = index.providerAccounts.get(provider) || [];
  if (sameProvider.length === 1) return sameProvider[0];
  return '';
}

// Click en la cuenta del rail: filtra los chats de esa cuenta; el click repetido vuelve a "Todas".
function selectAccountFilter(acc, pill) {
  const nextId = state.activeAccountId === acc.id ? null : acc.id;
  state.activeAccountId = nextId;
  state.activeServerId = null;
  if (nextId) {
    setActiveProviderFilter('all');
    if (typeof setActiveSidebarPill === 'function') setActiveSidebarPill(pill);
  } else if (typeof setActiveSidebarPill === 'function' && el.tabAllConvs) {
    setActiveSidebarPill(el.tabAllConvs);
  }
  showView('view-chat');
  renderConversations();
}

// Cambia el filtro de proveedor y sincroniza las chips del sidebar.
function setActiveProviderFilter(filter) {
  state.activeFilter = filter || 'all';
  const container = document.getElementById('chat-filters-container');
  if (container && typeof container.querySelectorAll === 'function') {
    container.querySelectorAll('.filter-chip').forEach(chip => {
      if (chip && chip.classList) {
        chip.classList.toggle('active', chip.dataset && chip.dataset.filter === state.activeFilter);
      }
    });
  }
}

function renderDynamicFilterChips(providers) {
  const container = document.getElementById('chat-filters-container');
  if (!container) return;

  container.innerHTML = `<button class="filter-chip ${state.activeFilter === 'all' ? 'active' : ''}" data-filter="all">Todos</button>`;

  const ordered = allKnownProviders().filter(p => providers.has(p.id));
  providers.forEach(id => {
    if (!ordered.some(p => p.id === id)) ordered.push(getProviderByEnum(id));
  });
  ordered.forEach(info => {
    const btn = document.createElement('button');
    btn.className = `filter-chip ${state.activeFilter === info.id ? 'active' : ''}`;
    btn.dataset.filter = info.id;
    btn.title = info.name;
    btn.innerHTML = `<i class="${info.icon}"></i>`;
    container.appendChild(btn);
  });

  // Re-enlazar listeners
  container.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      container.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      state.activeFilter = chip.dataset.filter;
      renderConversations();
    });
  });
}

// Clave de proveedor usada por la UI (id del manifiesto: 'whatsapp', 'telegram', 'matrix'…).
// El enum llega como nombre desde gRPC y como número en algunos fixtures de prueba.
function providerKey(provider) {
  return getProviderByEnum(provider).id;
}

// Copy del panel de emparejamiento según el proveedor que emitió el QR.
function qrCopyFor(provider) {
  const info = getProviderByEnum(provider);
  return { title: `Escanea con ${info.name}`, hint: info.qrInstructions || '' };
}

// Proveedores ofrecidos al crear una cuenta: manifiestos instalados y habilitados
// (o la tabla oficial cuando no hay ninguno).
function accountCreationProviders() {
  const fromManifests = providerManifests.filter(p => p.enabled && p.provider);
  return fromManifests.length > 0 ? fromManifests : allKnownProviders().filter(p => !p.fromManifest && p.provider);
}

// Rellena el selector de proveedor del alta de cuenta.
function populateAccountProviderOptions() {
  const select = el.newAccountProvider;
  if (!select) return;
  const previous = select.value;
  select.innerHTML = '';
  const providers = accountCreationProviders();
  providers.forEach(info => {
    const opt = document.createElement('option');
    opt.value = info.provider;
    opt.textContent = info.description ? `${info.name} — ${info.description}` : info.name;
    select.appendChild(opt);
  });
  const stillThere = providers.some(info => info.provider === previous);
  select.value = stillThere ? previous : (providers[0] ? providers[0].provider : '');
}

// Entradas generadas para el proveedor elegido: [{ field, input }].
let credentialInputs = [];

function credentialInputType(kind) {
  switch (kind) {
    case 'CREDENTIAL_FIELD_KIND_SECRET': return 'password';
    case 'CREDENTIAL_FIELD_KIND_PHONE': return 'tel';
    default: return 'text';
  }
}

// Ayuda de un campo: enlace externo si empieza con https://, texto plano en otro caso.
function buildCredentialHelp(help) {
  const text = String(help || '');
  if (/^https:\/\//i.test(text)) {
    const link = document.createElement('a');
    link.href = text;
    link.textContent = text;
    link.style.fontSize = '11px';
    link.style.color = 'var(--accent-conduit)';
    link.addEventListener('click', (e) => {
      if (e && e.preventDefault) e.preventDefault();
      if (window.conduitAPI && typeof window.conduitAPI.openExternal === 'function') window.conduitAPI.openExternal(text);
    });
    return link;
  }
  const small = document.createElement('small');
  small.textContent = text;
  small.className = 'text-muted';
  small.style.fontSize = '11px';
  return small;
}

// Genera los campos de credenciales del proveedor elegido a partir de su manifiesto.
function syncAccountCredentialFields() {
  if (!el.newAccountProvider) return;
  const info = getProviderByEnum(el.newAccountProvider.value);
  const container = el.accountCredentialFields;
  credentialInputs = [];
  if (container) {
    container.innerHTML = '';
    (info.credentialFields || []).forEach(field => {
      const wrapper = document.createElement('div');
      wrapper.className = 'cred-field';

      const label = document.createElement('label');
      label.textContent = field.required ? `${field.label || field.key} *` : (field.label || field.key);
      label.style.fontSize = '12px';
      label.style.color = 'var(--text-muted)';
      label.style.display = 'block';
      label.style.marginBottom = '4px';
      wrapper.appendChild(label);

      const input = document.createElement('input');
      input.type = credentialInputType(field.kind);
      if (field.kind === 'CREDENTIAL_FIELD_KIND_NUMBER') input.setAttribute('inputmode', 'numeric');
      input.id = `account-cred-${field.key}`;
      input.className = 'form-input';
      input.placeholder = field.placeholder || '';
      input.dataset.credKey = field.key;
      input.style.width = '100%';
      wrapper.appendChild(input);

      if (field.help) wrapper.appendChild(buildCredentialHelp(field.help));
      container.appendChild(wrapper);
      credentialInputs.push({ field, input });
    });
  }
  if (el.accountCredentialHint) {
    el.accountCredentialHint.textContent = info.credentialsHint || '';
  }
}

// Etiqueta del primer campo obligatorio vacío ('' si no falta ninguno).
function missingRequiredCredential() {
  const missing = credentialInputs.find(({ field, input }) => field.required && !(input.value || '').trim());
  return missing ? (missing.field.label || missing.field.key) : '';
}

// Reúne las credenciales escritas como { values }, o null si el proveedor no pide ninguna.
function buildAccountCredentials() {
  if (credentialInputs.length === 0) return null;
  const values = {};
  credentialInputs.forEach(({ field, input }) => {
    const value = (input.value || '').trim();
    if (value) values[field.key] = value;
  });
  return { values };
}

// Limpia los campos de credenciales después de guardar una cuenta.
function resetAccountCredentialFields() {
  credentialInputs.forEach(({ input }) => { input.value = ''; });
}

function renderAccountsGrid() {
  el.accountsGrid.innerHTML = '';
  if (state.accounts.length === 0) {
    el.accountsGrid.innerHTML = '<p class="text-muted">No hay cuentas de proveedores configuradas aún.</p>';
    return;
  }

  state.accounts.forEach(acc => {
    const card = document.createElement('div');
    card.className = 'account-card';
    const isConn = acc.status === 'connected';
    const isPairing = acc.status === 'pairing';
    const isDemo = acc.status === 'demo';
    const isError = acc.status === 'error';

    const provInfo = getProviderByEnum(acc.provider);
    const provIcon = provInfo.icon;

    let accountAvatarUrl = '';
    const myContact = findMyAccountContact(acc);
    if (myContact && myContact.avatar_url) {
      accountAvatarUrl = myContact.avatar_url;
    }
    const avatarContent = getAvatarHTML(accountAvatarUrl, acc.label || acc.identifier || 'Cuenta', `<i class="${provIcon}"></i>`);
    const qrCopy = qrCopyFor(acc.provider);

    const provBadge = provInfo.badge;

    // Una cuenta simulada nunca se pinta como conexión real.
    let statusClass = 'status-badge-disconnected';
    let statusLabel = acc.status || 'disconnected';
    if (isConn) statusClass = 'status-badge-connected';
    else if (isPairing) statusClass = 'status-badge-pairing';
    else if (isDemo) { statusClass = 'status-badge-demo'; statusLabel = 'demostración'; }
    else if (isError) { statusClass = 'status-badge-error'; statusLabel = 'error'; }

    card.innerHTML = `
      <div class="account-card-header">
        <div class="conv-avatar">
          ${avatarContent}
          <div class="conv-badge-provider ${provBadge}"${providerBadgeStyleAttr(provInfo)}><i class="${provIcon}"></i></div>
        </div>
        <div>
          <h4>${acc.label || acc.id}</h4>
          <span class="account-status-badge ${statusClass}">
            ${statusLabel}
          </span>
        </div>
      </div>
      <div>
        <p style="font-size:12px;color:var(--text-muted)">Proveedor: <strong>${acc.provider}</strong></p>
        <p style="font-size:11px;color:var(--text-dim)">Identificador: ${acc.identifier || 'default'}</p>
        ${isDemo || isError ? `
        <div class="account-status-message ${isError ? 'account-status-message-error' : ''}">
          ${escapeHTML(acc.status_message || (isDemo ? 'Modo demostración: esta cuenta todavía no habla con el proveedor real.' : 'La conexión falló.'))}
        </div>` : ''}
        ${isDemo ? '<p style="font-size:11px;color:var(--text-dim);margin-top:6px;">Datos de muestra: no hay mensajes reales del proveedor.</p>' : ''}
      </div>
      ${acc.qr_data_url ? `
        <div style="background:white;padding:12px;border-radius:8px;display:flex;flex-direction:column;align-items:center;margin-top:10px;">
          <p style="color:#111;font-size:12px;font-weight:bold;margin-bottom:6px;">${qrCopy.title}</p>
          <img src="${acc.qr_data_url}" alt="${qrCopy.title}" style="width:160px;height:160px;display:block;" />
          ${qrCopy.hint ? `<p style="color:#444;font-size:10px;margin-top:6px;">${qrCopy.hint}</p>` : ''}
        </div>` : (acc.qr_code ? `
        <div style="background:white;padding:8px;border-radius:6px;display:inline-block;text-align:center;margin-top:8px;">
          <p style="color:black;font-size:11px;font-weight:bold;margin-bottom:4px;">${qrCopy.title}</p>
          <pre style="color:black;font-size:8px;line-height:8px;font-family:monospace;">${escapeHTML(acc.qr_code)}</pre>
        </div>` : '')}
      <div style="display:flex;gap:8px;margin-top:auto;padding-top:10px;">
        ${isConn || isPairing || isDemo
          ? `<button class="btn-card btn-danger" data-account-id="${escapeHTML(acc.id)}" onclick="disconnectAccount(this.getAttribute('data-account-id'))">Desconectar</button>`
          : `<button class="btn-card btn-primary" data-account-id="${escapeHTML(acc.id)}" onclick="connectAccount(this.getAttribute('data-account-id'))">Conectar Ahora</button>`
        }
        <button class="btn-card" style="background:#3f4147;color:white;" data-account-id="${escapeHTML(acc.id)}" onclick="removeAccount(this.getAttribute('data-account-id'))" title="Eliminar Cuenta"><i class="fa-solid fa-trash"></i></button>
      </div>
    `;
    el.accountsGrid.appendChild(card);
  });
}

window.connectAccount = async (id) => {
  try {
    const res = await window.conduitAPI.connectAccount(id);
    if (res && res.account) {
      const idx = state.accounts.findIndex(a => a.id === id);
      if (idx !== -1) {
        state.accounts[idx] = res.account;
      }
      renderAccountsGrid();
      renderAccountsSidebar();
    }
    await loadAccounts();
    await loadConversations();
  } catch (e) {
    alert('Error conectando cuenta: ' + e.message);
  }
};

window.disconnectAccount = async (id) => {
  try {
    await window.conduitAPI.disconnectAccount(id);
    await loadAccounts();
  } catch (e) {
    alert('Error desconectando: ' + e.message);
  }
};

window.removeAccount = async (id) => {
  if (!confirm('¿Estás seguro de eliminar esta cuenta de conduitd?')) return;
  try {
    await window.conduitAPI.removeAccount(id);
    await loadAccounts();
  } catch (e) {
    alert('Error eliminando cuenta: ' + e.message);
  }
};

// ================= GESTIÓN DE CONTACTOS UNIFICADOS =================
async function loadContacts() {
  try {
    const contacts = await window.conduitAPI.listContacts();
    state.contacts = contacts || [];
    renderContactsList();
    renderAccountsSidebar();
    renderAccountsGrid();
    // La cuenta de una conversación puede resolverse recién ahora (canales del contacto).
    // El hash de renderConversations decide si hace falta reescribir el DOM.
    invalidateAccountMapping();
    if (state.activeAccountId) renderConversations();
    if (state.activeConversationId) {
      const activeConv = state.conversations.find(c => c.id === state.activeConversationId);
      if (activeConv) updateChannelSelector(activeConv);
    }
  } catch (err) {
    console.error('Error loadContacts:', err);
  }
}

function providerKeyFor(providerVal) {
  const info = providerInfoForChannel({ provider: providerVal });
  if (info && info.kind && info.kind !== 'default' && info.kind !== 'unknown') {
    return info.kind;
  }
  return String(providerVal || '').toLowerCase();
}

function resolveChannelAccountLabel(channel, contactChannels) {
  if (!channel) return '';
  const targetKey = providerKeyFor(channel.provider);
  const accountsForProvider = (state.accounts || []).filter(
    a => providerKeyFor(a.provider) === targetKey
  );
  const contactChannelsForProvider = (contactChannels || []).filter(
    x => providerKeyFor(x.provider) === targetKey
  );
  if (accountsForProvider.length <= 1 && contactChannelsForProvider.length <= 1) {
    return '';
  }
  if (channel.account_id) {
    const account = (state.accounts || []).find(a => a.id === channel.account_id);
    if (account) {
      return account.label || account.identifier || channel.account_id;
    }
    return channel.account_id;
  }
  return channel.handle || channel.remote_id || '';
}

function renderContactsList(filterQuery) {
  if (!el.contactsList) return;
  el.contactsList.innerHTML = '';

  const rawQuery = filterQuery !== undefined
    ? String(filterQuery)
    : (el.contactsSearchInput ? String(el.contactsSearchInput.value || '') : '');
  const query = rawQuery.trim().toLowerCase();

  const filtered = (state.contacts || []).filter(c => {
    if (!query) return true;
    const haystacks = [
      c.display_name,
      c.email,
      c.phone,
      ...(c.channels || []).flatMap(ch => [ch.handle, ch.remote_id]),
    ];
    return haystacks.some(v => v && String(v).toLowerCase().includes(query));
  });

  if (filtered.length === 0) {
    el.contactsList.innerHTML = '<p class="text-muted">No hay contactos para mostrar.</p>';
    return;
  }

  filtered.forEach(c => {
    const row = document.createElement('div');
    row.className = 'contact-row';
    const channels = c.channels || [];
    const avatarContent = getAvatarHTML(c.avatar_url, c.display_name || 'Contacto');
    const metaParts = [c.email, c.phone].filter(Boolean).map(v => escapeHTML(v));

    const chipsHtml = channels.map(ch => {
      const chInfo = providerInfoForChannel(ch);
      const chColor = chInfo.color || `var(--accent-${chInfo.id})`;
      const accountLabel = resolveChannelAccountLabel(ch, channels);
      const accountBadge = accountLabel
        ? `<span class="chip-account-label">${escapeHTML(accountLabel)}</span>`
        : '';
      const titleAttr = escapeHTML(ch.handle || ch.remote_id || chInfo.name);
      return `
        <button class="provider-chip" data-contact-id="${escapeHTML(c.id)}" data-channel-id="${escapeHTML(ch.id)}" onclick="startChatWithChannel(this.getAttribute('data-contact-id'), this.getAttribute('data-channel-id'))" title="${titleAttr}">
          <i class="${chInfo.icon}" style="color:${chColor}"></i>
          <span>${escapeHTML(chInfo.name)}</span>
          ${accountBadge}
        </button>
      `;
    }).join('');

    row.innerHTML = `
      <div class="contact-row-main">
        <div class="conv-avatar">${avatarContent}</div>
        <div class="contact-row-info">
          <div class="contact-row-name">${escapeHTML(c.display_name || 'Contacto')}</div>
          ${metaParts.length > 0 ? `<div class="contact-row-meta">${metaParts.join(' · ')}</div>` : ''}
        </div>
      </div>
      <div class="contact-channels-chips">
        ${chipsHtml || '<span class="text-muted" style="font-size:12px;">Sin canales activos</span>'}
      </div>
      <div class="contact-row-actions">
        <button type="button" class="icon-btn contact-info-btn" data-contact-info="${escapeHTML(c.id)}" title="Ver información del contacto" aria-label="Ver información del contacto">
          <i class="fa-solid fa-circle-info"></i>
        </button>
      </div>
    `;
    el.contactsList.appendChild(row);
  });
}

async function syncAllContacts() {
  if (el.btnSyncContacts) el.btnSyncContacts.disabled = true;
  if (el.contactsSyncStatus) el.contactsSyncStatus.textContent = 'Sincronizando contactos...';

  try {
    const res = await window.conduitAPI.syncContacts('', '');
    await loadContacts();
    if (el.contactsSyncStatus) {
      const synced = (res && res.synced_count) || 0;
      const unified = (res && res.unified_count) || 0;
      el.contactsSyncStatus.textContent = `${synced} sincronizados · ${unified} unificados`;
    }
  } catch (err) {
    console.error('Error syncAllContacts:', err);
    if (el.contactsSyncStatus) el.contactsSyncStatus.textContent = `Error al sincronizar: ${err.message}`;
  } finally {
    if (el.btnSyncContacts) el.btnSyncContacts.disabled = false;
  }
}

async function startChatWithChannel(contactId, channelId) {
  try {
    const conv = await window.conduitAPI.startChat(contactId, channelId || '');
    if (!conv || !conv.id) return;

    const existingIdx = state.conversations.findIndex(c => c.id === conv.id);
    if (existingIdx >= 0) {
      state.conversations[existingIdx] = {
        ...state.conversations[existingIdx],
        ...conv,
        last_message_preview: conv.last_message_preview || state.conversations[existingIdx].last_message_preview,
        unread_count: state.conversations[existingIdx].unread_count,
      };
    } else {
      state.conversations.unshift(conv);
    }
    state.activeAccountId = null;
    renderConversations();

    await selectConversation(conv.id);
    showView('view-chat');
    if (typeof setActiveSidebarPill === 'function' && el.tabAllConvs) {
      setActiveSidebarPill(el.tabAllConvs);
    }
    updateChannelSelector(conv);
    if (el.channelSelect && channelId) {
      el.channelSelect.value = channelId;
    }
  } catch (err) {
    console.error('Error startChatWithChannel:', err);
    alert('Error iniciando chat: ' + err.message);
  }
}
window.startChatWithChannel = startChatWithChannel;

// ================= PANEL DE INFORMACIÓN DE CONTACTO / GRUPO =================
// Drawer lateral con la identidad completa de un contacto o de un grupo. Cada cuenta
// vinculada (y cada miembro del grupo) ofrece iniciar un chat 1:1 desde su canal.
const INFO_ROLE_LABELS = { owner: 'Propietario', admin: 'Administrador', member: 'Miembro', unknown: 'Desconocido' };

function infoRoleLabel(role) {
  return INFO_ROLE_LABELS[String(role || '').toLowerCase()] || '';
}

// Sólo los roles de administración llevan badge; "member" se asume por defecto.
function infoRoleBadgeHTML(role) {
  const key = String(role || '').toLowerCase();
  if (key !== 'owner' && key !== 'admin') return '';
  return `<span class="role-badge role-badge-${escapeHTML(key)}">${escapeHTML(infoRoleLabel(key))}</span>`;
}

function findConversationById(conversationId) {
  return (state.conversations || []).find(c => c.id === conversationId) || null;
}

function setInfoPanelVisibility(open) {
  state.infoPanel.open = Boolean(open);
  if (el.chatInfoDrawer) el.chatInfoDrawer.classList.toggle('hidden', !open);
}

// Abre el drawer y mueve el foco dentro del panel (accesible por teclado).
function openInfoPanel(options) {
  const opts = options || {};
  state.infoPanel.kind = opts.kind || null;
  state.infoPanel.conversationId = opts.conversationId || null;
  state.infoPanel.contactId = opts.contactId || null;
  state.infoPanel.trigger = opts.trigger || null;
  setInfoPanelVisibility(true);
  if (el.chatInfoDrawer && typeof el.chatInfoDrawer.focus === 'function') {
    el.chatInfoDrawer.focus();
  }
}

// Cierra el drawer y devuelve el foco al control que lo abrió.
function closeInfoPanel() {
  const trigger = state.infoPanel.trigger;
  state.infoPanel.loading = false;
  state.infoPanel.trigger = null;
  setInfoPanelVisibility(false);
  if (trigger && typeof trigger.focus === 'function') trigger.focus();
}

function renderContactInfoPanel(contact) {
  if (!el.chatInfoBody) return;
  const channels = Array.isArray(contact.channels) ? contact.channels : [];
  const displayName = contact.display_name || contact.phone || 'Contacto';

  const metaParts = [];
  if (contact.phone) metaParts.push(`<span class="info-contact-meta"><i class="fa-solid fa-phone"></i> ${escapeHTML(contact.phone)}</span>`);
  if (contact.email) metaParts.push(`<span class="info-contact-meta"><i class="fa-solid fa-envelope"></i> ${escapeHTML(contact.email)}</span>`);

  const channelsHtml = channels.length > 0
    ? channels.map(ch => {
      const chInfo = providerInfoForChannel(ch);
      const accountLabel = resolveChannelAccountLabel(ch, channels);
      const remote = ch.handle || ch.remote_id || ch.id || '';
      const preferred = ch.is_preferred === true;
      const secondary = [remote, accountLabel].filter(Boolean).map(v => escapeHTML(v)).join(' · ');
      const preferredBadge = preferred ? '<span class="info-preferred-badge">Preferido</span>' : '';
      const startAction = ch.id
        ? `<button type="button" class="btn-card btn-secondary info-start-chat-btn" data-contact-id="${escapeHTML(contact.id)}" data-channel-id="${escapeHTML(ch.id)}" onclick="startChatFromInfo(this.getAttribute('data-contact-id'), this.getAttribute('data-channel-id'))" title="Iniciar chat desde ${escapeHTML(chInfo.name)}"><i class="fa-solid fa-comment-dots"></i> Iniciar chat</button>`
        : `<button type="button" class="btn-card btn-secondary info-start-chat-btn" disabled title="Esta cuenta no tiene un canal para iniciar el chat"><i class="fa-solid fa-comment-dots"></i> Iniciar chat</button>
           <span class="info-start-chat-reason">Esta cuenta no tiene un canal para iniciar el chat</span>`;
      return `
        <div class="info-channel${preferred ? ' info-channel-preferred' : ''}" data-channel-id="${escapeHTML(ch.id || '')}">
          <div class="info-channel-main">
            <i class="${chInfo.icon} info-channel-icon"></i>
            <div class="info-channel-text">
              <span class="info-channel-name">${escapeHTML(chInfo.name)} ${preferredBadge}</span>
              ${secondary ? `<span class="info-channel-meta">${secondary}</span>` : ''}
            </div>
          </div>
          ${startAction}
        </div>`;
    }).join('')
    : '<p class="info-empty">Este contacto todavía no tiene cuentas vinculadas.</p>';

  el.chatInfoBody.innerHTML = `
    <div class="info-hero">
      <div class="conv-avatar info-avatar">${getAvatarHTML(contact.avatar_url, displayName)}</div>
      <div class="info-hero-text">
        <h4 class="info-name">${escapeHTML(displayName)}</h4>
        ${metaParts.length > 0 ? `<div class="info-contact-meta-list">${metaParts.join('')}</div>` : ''}
      </div>
    </div>
    <div class="info-section">
      <h5 class="info-section-title">Cuentas vinculadas</h5>
      <div class="info-channels">${channelsHtml}</div>
    </div>
  `;
}

function renderGroupMemberRow(participant, adminActions) {
  const p = participant || {};
  const actions = adminActions || { allowed: false };
  const name = p.display_name || p.phone || p.remote_id || 'Miembro';
  const secondaryParts = [];
  if (p.phone && p.phone !== name) secondaryParts.push(p.phone);
  if (p.handle && p.handle !== name && secondaryParts.indexOf(p.handle) < 0) secondaryParts.push(p.handle);
  const secondary = secondaryParts.map(v => escapeHTML(v)).join(' · ');
  const selfMarker = p.is_self ? ' <span class="info-self-marker">Vos</span>' : '';
  const roleBadge = infoRoleBadgeHTML(p.role);
  // Sin contacto o sin canal resuelto no se puede iniciar el chat: se explica el motivo.
  const canStartChat = Boolean(p.contact_id && p.channel_id);
  const startAction = canStartChat
    ? `<button type="button" class="icon-btn info-start-chat" title="Iniciar chat con ${escapeHTML(name)}" data-contact-id="${escapeHTML(p.contact_id)}" data-channel-id="${escapeHTML(p.channel_id)}" onclick="startChatFromInfo(this.getAttribute('data-contact-id'), this.getAttribute('data-channel-id'))"><i class="fa-solid fa-comment-dots"></i></button>`
    : `<button type="button" class="icon-btn info-start-chat" disabled title="Este miembro todavía no está en tus contactos"><i class="fa-solid fa-comment-dots"></i></button>
       <span class="info-start-chat-reason">No está en tus contactos</span>`;
  const remoteId = String(p.remote_id || '');
  return `
    <li class="info-member${p.is_self ? ' info-member-self' : ''}" data-participant-remote-id="${escapeHTML(remoteId)}">
      <div class="conv-avatar info-member-avatar">${getAvatarHTML(p.avatar_url, name)}</div>
      <div class="info-member-text">
        <span class="info-member-name">${escapeHTML(name)}${selfMarker}</span>
        ${secondary ? `<span class="info-member-meta">${secondary}</span>` : ''}
      </div>
      ${roleBadge}
      ${startAction}
      ${renderGroupMemberActions(p, remoteId, actions)}
    </li>`;
}

// Acciones por miembro: quitar y promover/degradar. Nunca sobre uno mismo ni sobre el
// propietario del grupo; sólo existen cuando el gate de admin ya habilitó el panel.
function renderGroupMemberActions(participant, remoteId, adminActions) {
  if (!adminActions || !adminActions.allowed || !remoteId) return '';
  if (participant && participant.is_self) return '';
  const role = String((participant && participant.role) || '').toLowerCase();
  if (role === 'owner') return '';
  const escapedRemote = escapeHTML(remoteId);
  const buttons = [];
  if (role === 'admin') {
    buttons.push(`<button type="button" class="icon-btn info-member-action" data-member-action="demote" data-remote-id="${escapedRemote}" title="Degradar a miembro" onclick="demoteGroupMember(this.getAttribute('data-remote-id'))"><i class="fa-solid fa-user-minus"></i></button>`);
  } else {
    buttons.push(`<button type="button" class="icon-btn info-member-action" data-member-action="promote" data-remote-id="${escapedRemote}" title="Promover a administrador" onclick="promoteGroupMember(this.getAttribute('data-remote-id'))"><i class="fa-solid fa-user-shield"></i></button>`);
  }
  buttons.push(`<button type="button" class="icon-btn info-member-action info-member-remove" data-member-action="remove" data-remote-id="${escapedRemote}" title="Quitar del grupo" onclick="requestRemoveGroupMember(this.getAttribute('data-remote-id'))"><i class="fa-solid fa-user-xmark"></i></button>`);
  return `<span class="info-member-actions">${buttons.join('')}</span>`;
}

// ------------------- Acciones de admin de grupo (S1-S4) -------------------
const GROUP_ADMIN_CAPABILITY = 'group_admin';
const CONTACT_DIRECTORY_CAPABILITY = 'contact_directory';
const INFO_DIRECTORY_DEBOUNCE_MS = 200;
const INFO_DIRECTORY_LIMIT = 20;

// S4: una conversación con left_at_unix distinto de 0 ya fue abandonada.
function isConversationLeft(conv) {
  return Number(conv && conv.left_at_unix) > 0;
}

// La marca de salida puede llegar en la conversación o en el payload de detalles.
function conversationLeftState(conv, details) {
  const meta = (details && details.conversation) || null;
  if (meta && Number(meta.left_at_unix) > 0) return true;
  return isConversationLeft(conv);
}

function normalizeCapabilities(plugin) {
  const caps = plugin && plugin.manifest && Array.isArray(plugin.manifest.capabilities)
    ? plugin.manifest.capabilities
    : [];
  return caps.map(c => String(c || '').trim().toLowerCase()).filter(Boolean);
}

// Capacidades declaradas por el plugin que atiende al proveedor de la conversación.
function providerCapabilities(providerId) {
  const key = safeProviderId(providerId);
  if (!key) return [];
  const plugin = (state.plugins || []).find(p => p && p.manifest && safeProviderId(p.manifest.id) === key);
  return normalizeCapabilities(plugin);
}

function groupProviderId(conv, details) {
  const meta = (details && details.conversation) || {};
  if (meta.provider) return getProviderByEnum(meta.provider).id;
  return providerKindOf(conv || {});
}

// Cuenta del grupo: la del miembro propio según el snapshot, con el canal activo como respaldo.
function groupAccountId(conv, details) {
  const participants = (details && details.participants) || [];
  const self = participants.find(p => p && p.is_self && p.account_id);
  if (self) return self.account_id;
  const anyParticipant = participants.find(p => p && p.account_id);
  if (anyParticipant) return anyParticipant.account_id;
  const channelId = (conv && conv.active_channel_id) || '';
  if (channelId) {
    for (const contact of state.contacts || []) {
      const channel = (contact.channels || []).find(ch => ch && ch.id === channelId);
      if (channel && channel.account_id) return channel.account_id;
    }
  }
  return '';
}

// S1: las acciones sólo se ofrecen con rol propio owner/admin y la capability group_admin.
function groupAdminGate(conv, details) {
  const info = details || {};
  const provider = groupProviderId(conv, info);
  const capabilities = providerCapabilities(provider);
  const selfRole = String(info.self_role || '').toLowerCase();
  const directory = capabilities.indexOf(CONTACT_DIRECTORY_CAPABILITY) >= 0;

  if (conversationLeftState(conv, info)) {
    return { allowed: false, provider, directory, selfRole, reason: 'Ya no sos miembro de este grupo: no podés administrar sus miembros.' };
  }
  if (selfRole !== 'owner' && selfRole !== 'admin') {
    return { allowed: false, provider, directory, selfRole, reason: 'Sólo el propietario o un administrador del grupo puede administrar sus miembros.' };
  }
  if (capabilities.indexOf(GROUP_ADMIN_CAPABILITY) < 0) {
    return { allowed: false, provider, directory, selfRole, reason: `El plugin "${provider}" no admite administrar los miembros del grupo.` };
  }
  return { allowed: true, provider, directory, selfRole, reason: '' };
}

// S3: salir del grupo es un derecho de cualquier miembro, no exige rol owner/admin.
function leaveGroupGate(conv, details) {
  const info = details || {};
  const provider = groupProviderId(conv, info);
  const capabilities = providerCapabilities(provider);
  if (conversationLeftState(conv, info)) {
    return { allowed: false, provider, reason: 'Ya no sos miembro de este grupo.' };
  }
  if (capabilities.indexOf(GROUP_ADMIN_CAPABILITY) < 0) {
    return { allowed: false, provider, reason: `El plugin "${provider}" no admite salir del grupo.` };
  }
  return { allowed: true, provider, reason: '' };
}

// Candidatos desde los contactos guardados con canal del mismo proveedor y cuenta.
function savedGroupCandidates(conv, details) {
  const provider = safeProviderId(groupProviderId(conv, details));
  const accountId = String(groupAccountId(conv, details) || '');
  const out = [];
  (state.contacts || []).forEach(contact => {
    const channels = Array.isArray(contact.channels) ? contact.channels : [];
    const channel = channels.find(ch => {
      if (!ch) return false;
      if (safeProviderId(getProviderByEnum(ch.provider).id) !== provider) return false;
      if (accountId && String(ch.account_id || '') !== accountId) return false;
      return String(ch.remote_id || '').trim() !== '';
    });
    if (!channel) return;
    out.push({
      remote_id: String(channel.remote_id || '').trim(),
      contact_id: String(contact.id || ''),
      display_name: contact.display_name || channel.handle || channel.remote_id || '',
      phone: contact.phone || '',
      handle: channel.handle || '',
      avatar_url: contact.avatar_url || '',
      is_known_contact: true,
      source: 'contact'
    });
  });
  return out;
}

function candidateMatchesQuery(candidate, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  return ['display_name', 'phone', 'remote_id', 'handle'].some(field => String(candidate[field] || '').toLowerCase().includes(needle));
}

// Mezcla contactos guardados y directorio, descarta a los miembros del grupo y deduplica.
function addMemberCandidates(conv, details) {
  const picker = state.infoPanel.addMember;
  const participants = (details && details.participants) || [];
  const memberRemoteIds = new Set(participants.map(p => String((p && p.remote_id) || '').trim()).filter(Boolean));
  const seenRemoteIds = new Set();
  const seenContactIds = new Set();
  const out = [];
  const push = (raw) => {
    const remoteId = String((raw && raw.remote_id) || '').trim();
    if (!remoteId || memberRemoteIds.has(remoteId) || seenRemoteIds.has(remoteId)) return;
    const contactId = String((raw && raw.contact_id) || '').trim();
    if (contactId && seenContactIds.has(contactId)) return;
    seenRemoteIds.add(remoteId);
    if (contactId) seenContactIds.add(contactId);
    out.push({
      remote_id: remoteId,
      contact_id: contactId,
      display_name: raw.display_name || '',
      phone: raw.phone || '',
      handle: raw.handle || '',
      avatar_url: raw.avatar_url || '',
      is_known_contact: raw.is_known_contact === true,
      source: raw.source === 'contact' ? 'contact' : 'directory'
    });
  };
  savedGroupCandidates(conv, details).filter(c => candidateMatchesQuery(c, picker.query)).forEach(push);
  (picker.directory || []).forEach(entry => push(entry));
  return out;
}

function renderAddMemberCandidateRow(candidate) {
  const c = candidate || {};
  const name = c.display_name || c.phone || c.remote_id || 'Candidato';
  const metaParts = [];
  if (c.phone && c.phone !== name) metaParts.push(c.phone);
  if (c.handle && c.handle !== name) metaParts.push(c.handle);
  if (c.source === 'directory') metaParts.push('directorio');
  const meta = metaParts.map(v => escapeHTML(v)).join(' · ');
  const remoteId = String(c.remote_id || '');
  return `
    <li class="info-directory-candidate" data-candidate-remote-id="${escapeHTML(remoteId)}" data-candidate-contact-id="${escapeHTML(String(c.contact_id || ''))}">
      <div class="conv-avatar info-member-avatar">${getAvatarHTML(c.avatar_url, name)}</div>
      <div class="info-member-text">
        <span class="info-member-name">${escapeHTML(name)}</span>
        ${meta ? `<span class="info-member-meta">${meta}</span>` : ''}
      </div>
      <button type="button" class="btn-card btn-secondary info-add-candidate" data-candidate-add="${escapeHTML(remoteId)}" title="Agregar ${escapeHTML(name)} al grupo" onclick="addGroupMemberCandidate(this.getAttribute('data-candidate-add'))"><i class="fa-solid fa-plus"></i> Agregar</button>
    </li>`;
}

function renderAddMemberPicker(conv, details, gate) {
  const picker = state.infoPanel.addMember;
  const candidates = addMemberCandidates(conv, details);
  const notices = [];
  if (picker.directoryLoading) {
    notices.push('<p class="info-notice info-notice-busy"><i class="fa-solid fa-spinner fa-spin"></i> Buscando en el directorio del proveedor...</p>');
  }
  if (!gate.directory) {
    notices.push('<p class="info-notice info-notice-warning" data-directory-unavailable><i class="fa-solid fa-triangle-exclamation"></i> El directorio del proveedor no está disponible; se muestran sólo tus contactos guardados.</p>');
  } else if (picker.directoryError) {
    notices.push(`<p class="info-notice info-notice-warning" data-directory-unavailable><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHTML(picker.directoryError)}</p>`);
  }

  const candidatesHtml = candidates.length > 0
    ? `<ul class="info-directory-list">${candidates.map(renderAddMemberCandidateRow).join('')}</ul>`
    : '<p class="info-empty" data-add-member-empty>Todavía no hay candidatos para agregar.</p>';

  return `
    <div class="info-add-member" id="info-add-member-picker">
      <div class="info-add-member-search">
        <i class="fa-solid fa-magnifying-glass"></i>
        <input type="search" id="info-add-member-query" value="${escapeHTML(picker.query)}" placeholder="Buscar contacto o directorio..." autocomplete="off" oninput="setAddMemberQuery(this.value)" />
      </div>
      ${notices.join('')}
      ${candidatesHtml}
    </div>`;
}

function renderInfoConfirm(conv, details) {
  const confirm = state.infoPanel.confirm;
  if (!confirm) return '';
  const meta = (details && details.conversation) || {};
  const title = meta.title || (conv && conv.title) || 'el grupo';
  const isRemove = confirm.action === 'remove';
  const question = isRemove
    ? `¿Quitar a ${confirm.name || confirm.remoteId} de "${title}"?`
    : `¿Salir del grupo "${title}"?`;
  const detail = isRemove
    ? 'La persona deja de recibir los mensajes del grupo.'
    : 'Vas a dejar de recibir mensajes nuevos. El historial queda en tu lista, marcado como salido.';
  return `
    <div class="info-confirm" role="alertdialog" aria-label="${escapeHTML(question)}" data-info-confirm="${escapeHTML(confirm.action)}">
      <p class="info-confirm-question"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHTML(question)}</p>
      <p class="info-confirm-detail">${escapeHTML(detail)}</p>
      <div class="info-confirm-actions">
        <button type="button" class="btn-card btn-secondary" onclick="cancelInfoConfirm()">Cancelar</button>
        <button type="button" class="btn-card btn-danger" data-info-confirm-accept onclick="confirmInfoAction()"><i class="fa-solid fa-check"></i> Confirmar</button>
      </div>
    </div>`;
}

function renderGroupAdminSection(conv, details, gate) {
  const picker = state.infoPanel.addMember;
  const leave = leaveGroupGate(conv, details);
  if (!gate.allowed && !leave.allowed) {
    return `
      <div class="info-section info-admin-section">
        <h5 class="info-section-title">Administración</h5>
        <p class="info-notice info-notice-warning" data-admin-gate-reason><i class="fa-solid fa-lock"></i> ${escapeHTML(gate.reason || leave.reason)}</p>
      </div>`;
  }
  const notices = [];
  if (state.infoPanel.actionError) {
    notices.push(`<p class="info-notice info-notice-error" data-admin-action-error><i class="fa-solid fa-circle-exclamation"></i> ${escapeHTML(state.infoPanel.actionError)}</p>`);
  }
  if (state.infoPanel.actionBusy) {
    notices.push('<p class="info-notice info-notice-busy"><i class="fa-solid fa-spinner fa-spin"></i> Aplicando el cambio en el proveedor...</p>');
  }
  return `
    <div class="info-section info-admin-section">
      <h5 class="info-section-title">Administración</h5>
      ${notices.join('')}
      ${renderInfoConfirm(conv, details)}
      ${gate.allowed ? '' : `<p class="info-notice info-notice-warning" data-admin-gate-reason><i class="fa-solid fa-lock"></i> ${escapeHTML(gate.reason)}</p>`}
      <div class="info-admin-actions">
        ${gate.allowed ? '<button type="button" class="btn-card btn-secondary info-admin-action" id="btn-add-group-member" data-admin-action="add" onclick="toggleAddMemberPicker()"><i class="fa-solid fa-user-plus"></i> Agregar miembro</button>' : ''}
        <button type="button" class="btn-card btn-danger info-admin-action" id="btn-leave-group" data-admin-action="leave" onclick="requestLeaveGroup()"><i class="fa-solid fa-right-from-bracket"></i> Salir del grupo</button>
      </div>
      ${gate.allowed && picker.open ? renderAddMemberPicker(conv, details, gate) : ''}
    </div>`;
}

function renderGroupInfoPanel(conv, details) {
  if (!el.chatInfoBody) return;
  const info = details || {};
  const conversationMeta = info.conversation || {};
  const title = conversationMeta.title || (conv && conv.title) || 'Grupo';
  const avatarUrl = conversationMeta.avatar_url || (conv && conv.avatar_url) || '';
  const description = info.description || conversationMeta.description || '';
  const participants = Array.isArray(info.participants) ? info.participants : [];
  const memberCount = Number(info.member_count) > 0 ? Number(info.member_count) : participants.length;
  const selfRole = info.self_role || '';
  const refreshError = info.refresh_error || '';
  const infoAvailable = info.group_info_available !== false;
  const left = conversationLeftState(conv, info);
  const gate = groupAdminGate(conv, info);

  const notices = [];
  if (state.infoPanel.loading) {
    notices.push('<p class="info-notice info-notice-busy"><i class="fa-solid fa-spinner fa-spin"></i> Actualizando miembros desde el proveedor...</p>');
  }
  if (left) {
    notices.push('<p class="info-notice info-notice-warning" data-group-left-notice><i class="fa-solid fa-right-from-bracket"></i> Saliste de este grupo: el historial queda disponible, pero no podés enviar mensajes.</p>');
  }
  if (refreshError) {
    notices.push(`<p class="info-notice info-notice-warning"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHTML(refreshError)}</p>`);
  }
  if (details && !infoAvailable) {
    notices.push('<p class="info-notice info-notice-warning"><i class="fa-solid fa-circle-exclamation"></i> Esta cuenta no puede informar los miembros del grupo.</p>');
  }

  let membersHtml;
  if (left) {
    // S4: el snapshot de participantes se vació porque ya no pertenecemos al grupo.
    membersHtml = '<p class="info-empty" data-group-left-members>Ya no sos miembro de este grupo.</p>';
  } else if (participants.length > 0) {
    const adminActions = { allowed: gate.allowed, conversationId: state.infoPanel.conversationId };
    membersHtml = `<ul class="info-members">${participants.map(p => renderGroupMemberRow(p, adminActions)).join('')}</ul>`;
  } else if (state.infoPanel.loading) {
    membersHtml = '<p class="info-empty">Cargando miembros...</p>';
  } else if (!infoAvailable) {
    membersHtml = '<p class="info-empty">Esta cuenta no puede informar los miembros del grupo.</p>';
  } else {
    membersHtml = '<p class="info-empty">El grupo todavía no reportó sus miembros.</p>';
  }

  const roleLabel = selfRole ? (infoRoleLabel(selfRole) || selfRole) : '';
  el.chatInfoBody.innerHTML = `
    <div class="info-hero">
      <div class="conv-avatar info-avatar">${getAvatarHTML(avatarUrl, title, '👥')}</div>
      <div class="info-hero-text">
        <h4 class="info-name">${escapeHTML(title)}</h4>
        <span class="info-meta">${left ? 'Saliste del grupo' : `${memberCount} ${memberCount === 1 ? 'miembro' : 'miembros'}`}</span>
        ${roleLabel ? `<span class="info-self-role">Tu rol: ${escapeHTML(roleLabel)}</span>` : ''}
      </div>
    </div>
    ${description ? `<p class="info-description">${escapeHTML(description)}</p>` : ''}
    ${notices.join('')}
    <div class="info-section">
      <h5 class="info-section-title">Miembros</h5>
      ${membersHtml}
    </div>
    ${renderGroupAdminSection(conv, details, gate)}
  `;
}

// Re-render del drawer de grupo con los últimos detalles conocidos.
function renderCurrentInfoPanel() {
  if (!state.infoPanel.open || state.infoPanel.kind !== 'group') return;
  const conversationId = state.infoPanel.conversationId;
  const conv = findConversationById(conversationId);
  if (!conv) return;
  renderGroupInfoPanel(conv, state.infoPanel.details[conversationId] || null);
}

// Refleja en la lista y en el composer la conversación que devolvió una mutación.
function applyConversationDetailsToState(conversationId, details) {
  const meta = (details && details.conversation) || null;
  if (!meta) return;
  const conv = findConversationById(conversationId);
  if (!conv) return;
  if (meta.title) conv.title = meta.title;
  if (meta.avatar_url) conv.avatar_url = meta.avatar_url;
  if (meta.provider) conv.provider = meta.provider;
  if (typeof meta.left_at_unix !== 'undefined' && meta.left_at_unix !== null) {
    conv.left_at_unix = Number(meta.left_at_unix) || 0;
  }
  state.lastConversationsHash = '';
  renderConversations();
  if (state.activeConversationId === conversationId) {
    el.activeChatTitle.textContent = formatConversationTitle(conv);
    updateComposerLeftState();
  }
}

// S4: composer bloqueado con motivo visible para un grupo abandonado.
function updateComposerLeftState() {
  const conv = findConversationById(state.activeConversationId);
  const left = isConversationLeft(conv);
  if (el.composerLeftNotice) el.composerLeftNotice.classList.toggle('hidden', !left);
  if (el.messageInput) {
    el.messageInput.disabled = left;
    el.messageInput.placeholder = left ? 'Saliste de este grupo: no podés enviar mensajes' : 'Escribe un mensaje hacia conduitd...';
  }
  if (el.btnSend) {
    el.btnSend.disabled = left;
    el.btnSend.classList.toggle('disabled', left);
    el.btnSend.title = left ? 'Saliste de este grupo: no podés enviar mensajes' : 'Enviar Mensaje';
  }
  if (el.btnComposerTools) {
    el.btnComposerTools.disabled = left;
  }
  if (left && el.composerToolsMenu && !el.composerToolsMenu.classList.contains('hidden')) {
    toggleComposerToolsMenu(false);
  }
  if (el.composer) el.composer.classList.toggle('composer-left', left);
  return left;
}

function resetGroupAdminUiState() {
  state.infoPanel.actionBusy = false;
  state.infoPanel.actionError = '';
  state.infoPanel.confirm = null;
  const picker = state.infoPanel.addMember;
  if (picker.directoryTimer) clearTimeout(picker.directoryTimer);
  // Invalida cualquier búsqueda de directorio en vuelo.
  picker.directorySeq = (picker.directorySeq || 0) + 1;
  picker.open = false;
  picker.query = '';
  picker.directory = [];
  picker.directoryError = '';
  picker.directoryLoading = false;
  picker.directoryTimer = null;
}

function groupPanelContext() {
  const conversationId = state.infoPanel.conversationId;
  const conv = findConversationById(conversationId);
  const details = state.infoPanel.details[conversationId] || null;
  return { conversationId, conv, details, gate: groupAdminGate(conv, details), leave: leaveGroupGate(conv, details) };
}

// S2: el directorio es opcional; su ausencia o fallo nunca rompe el selector.
async function searchGroupDirectory(query) {
  const picker = state.infoPanel.addMember;
  if (!picker.open) return [];
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.gate.allowed) return [];
  const accountId = groupAccountId(ctx.conv, ctx.details);
  if (!ctx.gate.directory || !accountId) {
    picker.directory = [];
    picker.directoryError = '';
    picker.directoryLoading = false;
    renderInfoPanelKeepingSearchFocus();
    return [];
  }
  // Secuencia para descartar respuestas viejas: si otra búsqueda más reciente
  // salió mientras esta estaba en vuelo, su resultado no debe pisar el actual.
  const seq = (picker.directorySeq = (picker.directorySeq || 0) + 1);
  picker.directoryLoading = true;
  renderInfoPanelKeepingSearchFocus();
  try {
    const response = await window.conduitAPI.searchDirectory(accountId, String(query || ''), INFO_DIRECTORY_LIMIT);
    if (picker.directorySeq !== seq) return picker.directory;
    picker.directory = Array.isArray(response && response.entries) ? response.entries : [];
    picker.directoryError = String((response && response.error) || '');
  } catch (err) {
    if (picker.directorySeq !== seq) return picker.directory;
    picker.directory = [];
    picker.directoryError = `El directorio del proveedor no está disponible: ${(err && err.message) || 'error desconocido'}`;
  } finally {
    if (picker.directorySeq === seq) {
      picker.directoryLoading = false;
      renderInfoPanelKeepingSearchFocus();
    }
  }
  return picker.directory;
}

// El panel de información se re-renderiza entero, buscador incluido. Si el foco estaba
// en el buscador de agregar miembro lo devolvemos con el cursor al final: sin esto se
// pierde una letra por tecla y hay que volver a hacer clic para seguir escribiendo.
function renderInfoPanelKeepingSearchFocus() {
  const active = document.activeElement;
  const searching = Boolean(active && active.id === 'info-add-member-query');
  renderCurrentInfoPanel();
  if (!searching) return;
  const input = document.getElementById('info-add-member-query');
  if (!input) return;
  input.focus();
  const caret = input.value.length;
  if (typeof input.setSelectionRange === 'function') input.setSelectionRange(caret, caret);
}

function setAddMemberQuery(value) {
  const picker = state.infoPanel.addMember;
  if (!picker.open) return;
  picker.query = String(value || '');
  renderInfoPanelKeepingSearchFocus();
  if (picker.directoryTimer) clearTimeout(picker.directoryTimer);
  picker.directoryTimer = setTimeout(() => {
    picker.directoryTimer = null;
    searchGroupDirectory(picker.query);
  }, INFO_DIRECTORY_DEBOUNCE_MS);
}

function toggleAddMemberPicker() {
  const picker = state.infoPanel.addMember;
  const ctx = groupPanelContext();
  if (!ctx.gate.allowed) return;
  const opening = !picker.open;
  picker.open = opening;
  picker.query = '';
  picker.directory = [];
  picker.directoryError = '';
  state.infoPanel.actionError = '';
  renderCurrentInfoPanel();
  if (opening) searchGroupDirectory('');
}

// Ejecuta una mutación y re-renderiza el panel con el payload que confirma el proveedor.
async function runGroupAdminMutation(conversationId, request) {
  if (state.infoPanel.actionBusy) return null;
  state.infoPanel.actionBusy = true;
  state.infoPanel.actionError = '';
  renderCurrentInfoPanel();
  try {
    const details = await request();
    if (details) state.infoPanel.details[conversationId] = details;
    state.infoPanel.actionBusy = false;
    state.infoPanel.confirm = null;
    const picker = state.infoPanel.addMember;
    picker.open = false;
    picker.directory = [];
    picker.directoryError = '';
    state.infoPanel.loading = false;
    if (details) applyConversationDetailsToState(conversationId, details);
    renderCurrentInfoPanel();
    return details;
  } catch (err) {
    // S5: un rechazo del proveedor deja el snapshot y la marca de salida sin tocar.
    state.infoPanel.actionBusy = false;
    state.infoPanel.actionError = `El proveedor rechazó la acción: ${(err && err.message) || 'error desconocido'}`;
    renderCurrentInfoPanel();
    return null;
  }
}

async function addGroupMemberCandidate(remoteId) {
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.gate.allowed || !remoteId) return null;
  const candidate = addMemberCandidates(ctx.conv, ctx.details).find(c => c.remote_id === String(remoteId));
  if (!candidate) return null;
  return runGroupAdminMutation(ctx.conversationId, () => window.conduitAPI.addGroupMember(
    ctx.conversationId,
    candidate.contact_id || '',
    candidate.remote_id,
    candidate.display_name || ''
  ));
}

async function removeGroupMember(remoteId) {
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.gate.allowed || !remoteId) return null;
  return runGroupAdminMutation(ctx.conversationId, () => window.conduitAPI.removeGroupMember(ctx.conversationId, String(remoteId)));
}

async function setGroupMemberRole(remoteId, role) {
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.gate.allowed || !remoteId) return null;
  const normalized = String(role || '').toLowerCase() === 'admin' ? 'admin' : 'member';
  return runGroupAdminMutation(ctx.conversationId, () => window.conduitAPI.setGroupMemberRole(ctx.conversationId, String(remoteId), normalized));
}

function promoteGroupMember(remoteId) {
  return setGroupMemberRole(remoteId, 'admin');
}

function demoteGroupMember(remoteId) {
  return setGroupMemberRole(remoteId, 'member');
}

// S3: quitar a alguien pide confirmación explícita con el grupo y la persona.
function requestRemoveGroupMember(remoteId) {
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.gate.allowed || !remoteId) return;
  const participants = (ctx.details && ctx.details.participants) || [];
  const member = participants.find(p => String((p && p.remote_id) || '') === String(remoteId)) || {};
  state.infoPanel.actionError = '';
  state.infoPanel.addMember.open = false;
  state.infoPanel.confirm = {
    action: 'remove',
    remoteId: String(remoteId),
    name: member.display_name || member.phone || String(remoteId)
  };
  renderCurrentInfoPanel();
}

// S3: salir del grupo también pide confirmación y nombra el grupo.
function requestLeaveGroup() {
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.leave.allowed) return;
  state.infoPanel.actionError = '';
  state.infoPanel.addMember.open = false;
  state.infoPanel.confirm = { action: 'leave', remoteId: '', name: '' };
  renderCurrentInfoPanel();
}

function cancelInfoConfirm() {
  if (!state.infoPanel.confirm) return;
  state.infoPanel.confirm = null;
  renderCurrentInfoPanel();
}

async function confirmInfoAction() {
  const confirm = state.infoPanel.confirm;
  if (!confirm) return null;
  if (confirm.action === 'remove') return removeGroupMember(confirm.remoteId);
  if (confirm.action !== 'leave') return null;
  const ctx = groupPanelContext();
  if (!ctx.conv || !ctx.leave.allowed) return null;
  return runGroupAdminMutation(ctx.conversationId, () => window.conduitAPI.leaveGroup(ctx.conversationId));
}

// En un grupo el nombre de quien escribió es un botón: abre la información de ese
// contacto (sus cuentas, iniciar un 1:1), no la del grupo. En un 1:1 el nombre ya es el
// del contacto y el panel se abre desde el header, así que queda como texto.
function senderLabelHTML(msg, conv, senderName) {
  const label = escapeHTML(senderName);
  const remoteId = String((msg && msg.sender_remote_id) || '').trim();
  const clickable = Boolean(conv && conv.is_group && remoteId);
  if (!clickable) {
    return `<div class="msg-sender">${label}</div>`;
  }
  return `<button type="button" class="msg-sender msg-sender-link" data-conv-id="${escapeHTML(conv.id)}" data-sender-remote-id="${escapeHTML(remoteId)}" title="Ver la información de ${label}" onclick="openMessageSenderInfo(this.getAttribute('data-conv-id'), this.getAttribute('data-sender-remote-id'))">${label}</button>`;
}

// Resuelve el contacto detrás de un miembro del grupo y abre SU panel. Sin contacto
// guardado no hay información que mostrar: se dice explícitamente en lugar de abrir el
// panel del grupo.
async function openMessageSenderInfo(conversationId, remoteId) {
  const conv = findConversationById(conversationId);
  const cleanRemote = String(remoteId || '').trim();
  if (!conv || !conv.is_group || !cleanRemote) return;

  let details = state.infoPanel.details[conversationId] || null;
  if (!details) {
    try {
      details = await window.conduitAPI.getConversationDetails(conversationId, false);
    } catch (err) {
      details = null;
    }
    if (details) state.infoPanel.details[conversationId] = details;
  }

  const participant = ((details && details.participants) || [])
    .find(p => String((p && p.remote_id) || '') === cleanRemote) || null;
  const contactId = participant && participant.contact_id ? String(participant.contact_id) : '';
  if (contactId) {
    openContactInfoPanel(contactId, null);
    return;
  }

  // Miembro sin contacto guardado: se abre el panel de contacto vacío con el motivo.
  openInfoPanel({ kind: 'contact', contactId: null, trigger: null });
  if (el.chatInfoTitle) el.chatInfoTitle.textContent = 'Información del contacto';
  if (el.chatInfoBody) {
    const who = participant && participant.display_name ? participant.display_name : 'Este miembro';
    el.chatInfoBody.innerHTML = `<p class="info-empty" data-sender-not-contact>${escapeHTML(who)} no está en tus contactos, así que no hay información guardada.</p>`;
  }
}

function openContactInfoPanel(contactId, trigger) {
  const contact = (state.contacts || []).find(c => c.id === contactId) || null;
  openInfoPanel({ kind: 'contact', contactId, trigger });
  if (el.chatInfoTitle) el.chatInfoTitle.textContent = 'Información del contacto';
  if (contact) {
    renderContactInfoPanel(contact);
  } else if (el.chatInfoBody) {
    el.chatInfoBody.innerHTML = '<p class="info-empty">No hay información guardada de este contacto.</p>';
  }
}

async function openGroupInfoPanel(conversationId, trigger) {
  const conv = findConversationById(conversationId);
  if (!conv) return;
  openInfoPanel({ kind: 'group', conversationId, trigger });
  if (el.chatInfoTitle) el.chatInfoTitle.textContent = 'Información del grupo';
  // Cada apertura arranca sin picker ni confirmaciones de la vez anterior.
  resetGroupAdminUiState();
  // Se muestran los miembros persistidos mientras se refresca contra el proveedor.
  state.infoPanel.loading = true;
  renderGroupInfoPanel(conv, state.infoPanel.details[conversationId] || null);

  let details = null;
  let transportError = '';
  try {
    details = await window.conduitAPI.getConversationDetails(conversationId, true);
  } catch (err) {
    transportError = `No se pudo actualizar la información del grupo: ${(err && err.message) || 'error desconocido'}`;
  }
  if (!state.infoPanel.open || state.infoPanel.conversationId !== conversationId) return;
  state.infoPanel.loading = false;
  if (details) state.infoPanel.details[conversationId] = details;
  const cached = details || state.infoPanel.details[conversationId] || null;
  if (transportError) {
    renderGroupInfoPanel(conv, cached ? { ...cached, refresh_error: transportError } : { refresh_error: transportError });
    return;
  }
  renderGroupInfoPanel(conv, details || cached);
}

// Abre el panel que corresponde a la conversación activa (grupo o contacto 1:1).
function openActiveConversationInfo(trigger) {
  const conv = findConversationById(state.activeConversationId);
  if (!conv) return;
  if (conv.is_group) {
    openGroupInfoPanel(conv.id, trigger);
    return;
  }
  const contact = (state.contacts || []).find(c => c.id === conv.contact_id || c.id === conv.id);
  openContactInfoPanel(contact ? contact.id : (conv.contact_id || conv.id), trigger);
}

// Delegated click for the info affordance of a contact row (the row itself keeps its behavior).
function handleContactsListClick(event) {
  const target = event && event.target;
  const btn = target && typeof target.closest === 'function' ? target.closest('.contact-info-btn') : null;
  if (!btn) return;
  if (typeof event.stopPropagation === 'function') event.stopPropagation();
  const contactId = (btn.dataset && btn.dataset.contactInfo) || '';
  if (!contactId) return;
  openContactInfoPanel(contactId, btn);
}

// Acción de "Iniciar chat" desde el panel: nunca se intenta con ids vacíos.
function startChatFromInfo(contactId, channelId) {
  if (!contactId || !channelId) return;
  closeInfoPanel();
  startChatWithChannel(contactId, channelId);
}

window.openActiveConversationInfo = openActiveConversationInfo;
window.openContactInfoPanel = openContactInfoPanel;
window.openGroupInfoPanel = openGroupInfoPanel;
window.closeInfoPanel = closeInfoPanel;
window.startChatFromInfo = startChatFromInfo;
// Acciones de admin de grupo expuestas a los handlers inline del drawer.
window.toggleAddMemberPicker = toggleAddMemberPicker;
window.setAddMemberQuery = setAddMemberQuery;
window.openMessageSenderInfo = openMessageSenderInfo;
window.addGroupMemberCandidate = addGroupMemberCandidate;
window.promoteGroupMember = promoteGroupMember;
window.demoteGroupMember = demoteGroupMember;
window.requestRemoveGroupMember = requestRemoveGroupMember;
window.requestLeaveGroup = requestLeaveGroup;
window.confirmInfoAction = confirmInfoAction;
window.cancelInfoConfirm = cancelInfoConfirm;

// Cargar Plugins
async function loadPlugins() {
  try {
    const plugins = await window.conduitAPI.listPlugins();
    state.plugins = plugins || [];
    rebuildProviderRegistry(state.plugins);
    updatePluginsBadge();
    renderPlugins();
    refreshProviderViews();
  } catch (err) {
    console.error('Error loadPlugins:', err);
  }
}

function updatePluginsBadge() {
  const plugins = state.plugins || [];
  const updatesCount = plugins.filter(p => Boolean(p.update_available)).length;
  const newCount = plugins.filter(p => Boolean(p.is_new) && !p.update_available).length;
  const totalCount = updatesCount + newCount;

  if (el.pluginsUpdateBadge) {
    if (totalCount > 0) {
      el.pluginsUpdateBadge.textContent = String(totalCount);
      el.pluginsUpdateBadge.classList.remove('hidden');
    } else {
      el.pluginsUpdateBadge.textContent = '';
      el.pluginsUpdateBadge.classList.add('hidden');
    }
  }

  if (el.btnUpdateAllPlugins) {
    el.btnUpdateAllPlugins.disabled = !plugins.some(
      p => Boolean(p.update_available) && !p.managed_externally && p.compatible !== false
    );
  }
}

function showPluginsFeedback(message, isError = false) {
  if (!el.pluginsActionFeedback) return;
  if (!message) {
    el.pluginsActionFeedback.textContent = '';
    el.pluginsActionFeedback.classList.add('hidden');
    el.pluginsActionFeedback.classList.remove('account-status-message-error');
    return;
  }
  el.pluginsActionFeedback.textContent = message;
  el.pluginsActionFeedback.classList.remove('hidden');
  el.pluginsActionFeedback.classList.toggle('account-status-message-error', Boolean(isError));
}

// Vuelve a pintar lo que depende de los manifiestos (selector de alta, cuentas, badges).
function refreshProviderViews() {
  populateAccountProviderOptions();
  syncAccountCredentialFields();
  if (state.accounts && state.accounts.length > 0) {
    renderAccountsSidebar();
    renderAccountsGrid();
  }
  if (state.conversations && state.conversations.length > 0) renderConversations();
}

function renderPlugins() {
  el.pluginsList.innerHTML = '';
  if (state.plugins.length === 0) {
    el.pluginsList.innerHTML = '<p class="text-muted">No se detectaron plugins en conduitd.</p>';
    return;
  }

  state.plugins.forEach(p => {
    const isEnabled = p.is_enabled !== undefined ? p.is_enabled : (p.enabled || false);
    const isInstalled = p.is_installed !== undefined ? p.is_installed : true;
    const isCompatible = p.compatible !== false;
    const isExternal = Boolean(p.managed_externally);
    const div = document.createElement('div');
    div.className = 'account-card';
    div.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
        <div>
          <h4>${escapeHTML(p.name || p.id)} (v${escapeHTML(p.version || '1.0')})</h4>
          <p style="font-size:13px;color:var(--text-muted)">${escapeHTML(p.description || 'Plugin oficial de canal')}</p>
          ${p.author ? `<p style="font-size:11px;color:var(--text-dim);margin-top:2px;">Autor: ${escapeHTML(p.author)}</p>` : ''}
          ${isInstalled && p.manifest && p.manifest.version ? `<p style="font-size:11px;color:var(--text-dim);margin-top:2px;">Versión instalada: ${escapeHTML(p.manifest.version)}</p>` : ''}
          ${p.repository ? `<p style="font-size:11px;color:var(--text-dim);margin-top:2px;">Repositorio: ${escapeHTML(p.repository)}</p>` : ''}
          ${isInstalled && p.path ? `<p style="font-size:11px;color:var(--text-dim);margin-top:2px;word-break:break-all;">Ruta: ${escapeHTML(p.path)}</p>` : ''}
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
          <span class="account-status-badge ${p.is_third_party ? 'status-badge-third-party' : 'status-badge-official'}">
            ${p.is_third_party ? 'Third-Party' : 'Official'}
          </span>
          ${p.is_new ? '<span class="account-status-badge status-badge-new">Nuevo</span>' : ''}
          ${p.update_available && p.latest_version ? `<span class="account-status-badge status-badge-update">Actualización v${escapeHTML(p.latest_version)}</span>` : ''}
          ${isExternal ? '<span class="account-status-badge status-badge-external">Gestionado externamente</span>' : ''}
          <span class="account-status-badge ${isEnabled ? 'status-badge-connected' : 'status-badge-disconnected'}">
            ${isEnabled ? 'Habilitado' : 'Deshabilitado'}
          </span>
        </div>
      </div>
      ${!isCompatible ? `<div class="account-status-message account-status-message-error">Incompatible: ${escapeHTML(p.incompatibility_reason || 'Versión de SDK no compatible')}</div>` : ''}
    `;

    const actionsDiv = document.createElement('div');
    actionsDiv.style.marginTop = '12px';
    actionsDiv.style.display = 'flex';
    actionsDiv.style.gap = '8px';
    actionsDiv.style.flexWrap = 'wrap';

    if (!isInstalled) {
      const btnInstall = document.createElement('button');
      btnInstall.className = 'btn-card btn-primary btn-install-plugin';
      btnInstall.innerHTML = '<i class="fa-solid fa-download"></i> Instalar';
      btnInstall.disabled = !isCompatible;
      if (!isCompatible) {
        btnInstall.title = p.incompatibility_reason || 'Plugin incompatible';
      }
      btnInstall.addEventListener('click', async () => {
        try {
          const res = await window.conduitAPI.installPlugin(p.id);
          if (res && res.success === false) {
            showPluginsFeedback(res.message || 'Error al instalar plugin', true);
          } else {
            showPluginsFeedback(res && res.message ? res.message : `Plugin ${p.id} instalado.`);
          }
          await loadPlugins();
        } catch (e) {
          alert('Error al instalar plugin: ' + e.message);
        }
      });
      actionsDiv.appendChild(btnInstall);
    } else {
      const btnToggle = document.createElement('button');
      btnToggle.className = `btn-card ${isEnabled ? 'btn-danger' : 'btn-primary'} btn-toggle-plugin`;
      btnToggle.innerHTML = `<i class="fa-solid ${isEnabled ? 'fa-pause' : 'fa-play'}"></i> ${isEnabled ? 'Deshabilitar' : 'Habilitar'}`;
      btnToggle.addEventListener('click', async () => {
        try {
          await window.conduitAPI.togglePlugin(p.id, !isEnabled);
          await loadPlugins();
        } catch (e) {
          alert('Error al conmutar plugin: ' + e.message);
        }
      });
      actionsDiv.appendChild(btnToggle);

      if (p.update_available) {
        const btnUpdate = document.createElement('button');
        btnUpdate.className = 'btn-card btn-primary btn-update-plugin';
        btnUpdate.innerHTML = `<i class="fa-solid fa-arrow-up"></i> Actualizar${p.latest_version ? ` (v${escapeHTML(p.latest_version)})` : ''}`;
        btnUpdate.disabled = isExternal || !isCompatible;
        if (isExternal) {
          btnUpdate.title = 'Este plugin está gestionado externamente y no puede actualizarse desde la GUI.';
        } else if (!isCompatible) {
          btnUpdate.title = p.incompatibility_reason || 'Plugin incompatible';
        }
        btnUpdate.addEventListener('click', async () => {
          try {
            const res = await window.conduitAPI.updatePlugin(p.id, false);
            if (res && res.success === false) {
              showPluginsFeedback(res.message || 'Error al actualizar plugin', true);
            } else {
              showPluginsFeedback(res && res.message ? res.message : `Plugin ${p.id} actualizado.`);
            }
            await loadPlugins();
          } catch (e) {
            alert('Error al actualizar plugin: ' + e.message);
          }
        });
        actionsDiv.appendChild(btnUpdate);
      }

      const btnUninstall = document.createElement('button');
      btnUninstall.className = 'btn-card btn-danger btn-uninstall-plugin';
      btnUninstall.innerHTML = '<i class="fa-solid fa-trash"></i> Desinstalar';
      btnUninstall.disabled = isExternal;
      if (isExternal) {
        btnUninstall.title = 'Este plugin está gestionado externamente y no puede desinstalarse desde la GUI.';
      }
      btnUninstall.addEventListener('click', () => {
        const existingConfirm = Array.from(div.children || []).find(c => c.classList && c.classList.contains('uninstall-confirm'));
        if (existingConfirm) return;
        const confirmBox = document.createElement('div');
        confirmBox.className = 'uninstall-confirm';
        const promptText = document.createElement('span');
        promptText.textContent = `¿Desinstalar ${p.name || p.id}?`;
        const btnGroup = document.createElement('div');
        btnGroup.style.display = 'flex';
        btnGroup.style.gap = '6px';

        const btnConfirm = document.createElement('button');
        btnConfirm.className = 'btn-card btn-danger btn-confirm-uninstall';
        btnConfirm.textContent = 'Confirmar';
        btnConfirm.addEventListener('click', async () => {
          try {
            const res = await window.conduitAPI.uninstallPlugin(p.id);
            if (res && res.success === false) {
              showPluginsFeedback(res.message || 'Error al desinstalar plugin', true);
            } else {
              showPluginsFeedback(res && res.message ? res.message : `Plugin ${p.id} desinstalado.`);
            }
            await loadPlugins();
          } catch (e) {
            alert('Error al desinstalar plugin: ' + e.message);
          }
        });

        const btnCancel = document.createElement('button');
        btnCancel.className = 'btn-card btn-secondary btn-cancel-uninstall';
        btnCancel.textContent = 'Cancelar';
        btnCancel.addEventListener('click', () => {
          confirmBox.remove();
        });

        btnGroup.appendChild(btnConfirm);
        btnGroup.appendChild(btnCancel);
        confirmBox.appendChild(promptText);
        confirmBox.appendChild(btnGroup);
        div.appendChild(confirmBox);
      });
      actionsDiv.appendChild(btnUninstall);
    }

    div.appendChild(actionsDiv);
    el.pluginsList.appendChild(div);
  });
}

async function loadAboutInfo() {
  try {
    let appInfo = state.appInfo || null;
    if (window.conduitAPI.getAppInfo) {
      appInfo = await window.conduitAPI.getAppInfo();
      state.appInfo = appInfo;
    }

    let status = state.daemonStatus || null;
    if (!status && window.conduitAPI.getStatus) {
      status = await window.conduitAPI.getStatus();
      state.daemonStatus = status;
    }

    if (el.aboutGuiVersion) {
      el.aboutGuiVersion.textContent = appInfo && appInfo.version ? `v${appInfo.version}` : '-';
    }
    if (el.aboutCoreVersion) {
      el.aboutCoreVersion.textContent = status && status.core_version ? `v${status.core_version}` : '-';
    }
    if (el.aboutSdkProtocol) {
      el.aboutSdkProtocol.textContent = status && status.protocol_version ? `SDK Protocol v${status.protocol_version}` : 'SDK Protocol v-';
    }
    if (el.aboutTuiVersion) {
      el.aboutTuiVersion.textContent = status && status.tui_version ? `v${status.tui_version}` : 'Not installed';
    }
    if (el.aboutPackaging) {
      if (appInfo && (appInfo.packagingMode || appInfo.platform)) {
        const pkg = [appInfo.platform, appInfo.packagingMode].filter(Boolean).join(' / ');
        el.aboutPackaging.textContent = pkg || '-';
      } else {
        el.aboutPackaging.textContent = '-';
      }
    }
    if (el.aboutCheckedAt) {
      el.aboutCheckedAt.textContent = state.lastUpdateCheckAt
        ? `Última comprobación: ${state.lastUpdateCheckAt}`
        : '';
    }

    if (el.aboutPluginsTbody) {
      const installed = (state.plugins || []).filter(p => p.is_installed !== false);
      if (installed.length === 0) {
        el.aboutPluginsTbody.innerHTML = '<tr><td colspan="6" class="text-muted">Sin plugins instalados</td></tr>';
      } else {
        el.aboutPluginsTbody.innerHTML = installed.map(p => {
          const isEnabled = p.is_enabled !== undefined ? p.is_enabled : Boolean(p.enabled);
          const ver = (p.manifest && p.manifest.version) || p.version || '-';
          const latestVer = p.latest_version ? `v${escapeHTML(p.latest_version)}` : '-';
          const sourceLabel = p.is_third_party ? 'Third-Party' : 'Official';
          const isCompatible = p.compatible !== false;
          const compatLabel = isCompatible
            ? 'Compatible'
            : `Incompatible${p.incompatibility_reason ? `: ${escapeHTML(p.incompatibility_reason)}` : ''}`;
          return `<tr>
            <td>${escapeHTML(p.name || p.id)}</td>
            <td><span class="account-status-badge ${p.is_third_party ? 'status-badge-third-party' : 'status-badge-official'}">${sourceLabel}</span></td>
            <td>v${escapeHTML(ver)}</td>
            <td>${latestVer}</td>
            <td>${compatLabel}</td>
            <td>${isEnabled ? 'Habilitado' : 'Deshabilitado'}</td>
          </tr>`;
        }).join('');
      }
    }
  } catch (err) {
    console.error('Error loadAboutInfo:', err);
  }
}

function setAboutUpdateBanner(html, visible = true) {
  if (!el.aboutUpdateStatus) return;
  el.aboutUpdateStatus.innerHTML = html;
  el.aboutUpdateStatus.classList.toggle('hidden', !visible);
}

async function checkForUpdates(forceRefresh = true, { background = false } = {}) {
  try {
    if (!background) {
      if (el.btnCheckUpdates) el.btnCheckUpdates.disabled = true;
      setAboutUpdateBanner('<span>Buscando actualizaciones...</span>', true);
    }

    const appInfo = state.appInfo || (window.conduitAPI.getAppInfo ? await window.conduitAPI.getAppInfo() : null);
    state.appInfo = appInfo;

    const updatesRes = window.conduitAPI.checkUpdates
      ? await window.conduitAPI.checkUpdates(forceRefresh, appInfo && appInfo.version)
      : null;
    if (updatesRes) {
      state.lastUpdateCheckAt = updatesRes.checked_at || new Date().toISOString();
    }
    if (updatesRes && Array.isArray(updatesRes.plugins)) {
      state.plugins = updatesRes.plugins;
      updatePluginsBadge();
      renderPlugins();
    }
    await loadAboutInfo();

    const parts = [];
    if (!background && appInfo && appInfo.selfUpdateSupported && window.conduitAPI.checkAppUpdate) {
      const appCheck = await window.conduitAPI.checkAppUpdate();
      if (appCheck && appCheck.updateAvailable && appCheck.updateInfo && appCheck.updateInfo.version) {
        parts.push(`<span>Nueva versión de GUI disponible: <strong>v${escapeHTML(appCheck.updateInfo.version)}</strong></span>`);
        parts.push('<button type="button" class="btn-card btn-primary" id="btn-download-app-update">Descargar actualización</button>');
      } else if (appCheck && appCheck.error) {
        parts.push(`<span>Error buscando actualización de GUI: ${escapeHTML(appCheck.error)}</span>`);
      } else {
        parts.push('<span>GUI actualizada.</span>');
      }
    } else if (updatesRes && updatesRes.gui_update_available && updatesRes.gui_latest_version && updatesRes.gui_release_url) {
      parts.push(`<span>Nueva versión de GUI disponible: <strong>v${escapeHTML(updatesRes.gui_latest_version)}</strong></span>`);
      parts.push('<button type="button" class="btn-card btn-primary" id="btn-open-gui-release">Ver release en GitHub</button>');
    } else if (!background) {
      parts.push('<span>GUI actualizada.</span>');
    }

    if (updatesRes && updatesRes.core_update_available && updatesRes.core_latest_version) {
      parts.push(`<span>Core v${escapeHTML(updatesRes.core_latest_version)} disponible.</span>`);
    }

    if (parts.length > 0) {
      setAboutUpdateBanner(parts.join(' '), true);
    }

    const btnDownload = document.getElementById('btn-download-app-update');
    if (btnDownload && window.conduitAPI.downloadAppUpdate) {
      btnDownload.onclick = async () => {
        btnDownload.disabled = true;
        await window.conduitAPI.downloadAppUpdate();
      };
    }

    const btnOpenRelease = document.getElementById('btn-open-gui-release');
    if (btnOpenRelease && updatesRes && updatesRes.gui_release_url && window.conduitAPI.openExternal) {
      btnOpenRelease.onclick = () => {
        window.conduitAPI.openExternal(updatesRes.gui_release_url);
      };
    }
  } catch (err) {
    if (!background) {
      setAboutUpdateBanner(`<span>Error al buscar actualizaciones: ${escapeHTML(err.message)}</span>`, true);
    }
  } finally {
    if (!background && el.btnCheckUpdates) el.btnCheckUpdates.disabled = false;
  }
}

function setupAppUpdateEvents() {
  if (!window.conduitAPI || !window.conduitAPI.onAppUpdateEvent) return;
  window.conduitAPI.onAppUpdateEvent((evt) => {
    if (!evt || !evt.type) return;
    if (evt.type === 'update-available') {
      const ver = evt.version ? `v${escapeHTML(evt.version)}` : '';
      setAboutUpdateBanner(
        `<span>Nueva versión de GUI disponible: <strong>${ver}</strong></span> <button type="button" class="btn-card btn-primary" id="btn-download-app-update">Descargar actualización</button>`,
        true
      );
      const btnDownload = document.getElementById('btn-download-app-update');
      if (btnDownload && window.conduitAPI.downloadAppUpdate) {
        btnDownload.onclick = async () => {
          btnDownload.disabled = true;
          await window.conduitAPI.downloadAppUpdate();
        };
      }
    } else if (evt.type === 'download-progress' || evt.type === 'downloading') {
      const rawPct = typeof evt.percent === 'number'
        ? evt.percent
        : (evt.progress && typeof evt.progress.percent === 'number' ? evt.progress.percent : 0);
      const pct = Math.round(rawPct);
      setAboutUpdateBanner(`<span>Descargando actualización: ${pct}%</span>`, true);
    } else if (evt.type === 'update-downloaded' || evt.type === 'downloaded') {
      setAboutUpdateBanner(
        '<span>Actualización descargada y lista.</span> <button type="button" class="btn-card btn-primary" id="btn-install-app-update">Reiniciar para actualizar</button>',
        true
      );
      const btnInstall = document.getElementById('btn-install-app-update');
      if (btnInstall && window.conduitAPI.installAppUpdate) {
        btnInstall.addEventListener('click', () => {
          window.conduitAPI.installAppUpdate();
        });
      }
    } else if (evt.type === 'update-error' || evt.type === 'error') {
      setAboutUpdateBanner(`<span>Error de actualización: ${escapeHTML(evt.message || 'desconocido')}</span>`, true);
    }
  });
}

// ================= CONFIGURACIONES (Telegram, Discord, ZapZap) =================
async function loadSettings() {
  try {
    const s = await window.conduitAPI.getSettings();
    state.settings = s || {};
    applySettingsToForm(state.settings);
    applySettingsUI(state.settings);
  } catch (err) {
    console.error('Error loadSettings:', err);
  }
}

function applySettingsToForm(s) {
  if (!s) return;
  if (s.language) document.getElementById('setting-language').value = s.language;
  if (s.timezone) document.getElementById('setting-timezone').value = s.timezone;
  if (s.theme) document.getElementById('setting-theme').value = s.theme;
  if (s.message_font_size) document.getElementById('setting-font-size').value = s.message_font_size;
  if (s.download_directory) document.getElementById('setting-download-dir').value = s.download_directory;
  if (s.spellcheck_language) document.getElementById('setting-spellcheck-language').value = s.spellcheck_language;

  document.getElementById('setting-spellcheck-enabled').checked = s.spellcheck_enabled !== false;
  document.getElementById('setting-notifications-enabled').checked = s.notifications_enabled !== false;
  document.getElementById('setting-notify-preview').checked = s.notify_preview !== false;
  document.getElementById('setting-notify-sound').checked = s.notify_sound !== false;
  document.getElementById('setting-notify-flash').checked = s.notify_flash_taskbar !== false;
  document.getElementById('setting-show-badge').checked = s.show_unread_badge !== false;
  document.getElementById('setting-enable-markdown').checked = s.enable_markdown !== false;
  document.getElementById('setting-auto-media').checked = s.auto_download_media !== false;
  document.getElementById('setting-auto-docs').checked = s.auto_download_documents === true;
  document.getElementById('setting-minimize-tray').checked = s.minimize_to_tray !== false;
  document.getElementById('setting-hardware-accel').checked = s.hardware_acceleration !== false;
  const compactEl = document.getElementById('setting-compact-mode');
  if (compactEl) compactEl.checked = s.compact_message_mode === true;
  const startMinEl = document.getElementById('setting-start-minimized');
  if (startMinEl) startMinEl.checked = s.start_minimized === true;
}

function applySettingsUI(s) {
  if (!s) return;
  
  // 1. Aplicar tema visual en body y clase compact-mode si corresponde
  document.body.className = `theme-${s.theme || 'dark'}`;
  if (s.compact_message_mode) {
    document.body.classList.add('compact-mode');
  }

  // 2. Aplicar tamaño de fuente en mensajes y composer
  const fontSize = s.message_font_size || 15;
  if (document.documentElement && document.documentElement.style && typeof document.documentElement.style.setProperty === 'function') {
    document.documentElement.style.setProperty('--font-size-msg', `${fontSize}px`);
  }
  document.querySelectorAll('.msg-body').forEach(m => {
    m.style.fontSize = `${fontSize}px`;
  });
  const inputEl = document.getElementById('message-input');
  if (inputEl) {
    inputEl.style.fontSize = `${fontSize}px`;
  }

  // 3. Configuración del corrector ortográfico en textarea
  const msgInput = document.getElementById('message-input');
  if (msgInput) {
    msgInput.spellcheck = s.spellcheck_enabled !== false;
    msgInput.lang = s.spellcheck_language || 'es-ES';
  }

  // 4. Fase 3: i18n/zona horaria y ajustes del shell nativo (tray/badge/GPU).
  applyLanguageAndTimezone(s);
  notifyShellSettings(s);
}

// Aplica el idioma al documento y la zona horaria a los relojes de la UI.
function applyLanguageAndTimezone(s) {
  const language = (s && s.language) || 'es';
  const timezone = (s && s.timezone) || '';
  state.language = language;
  state.timezone = timezone;
  if (document.documentElement) {
    if (typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('lang', language);
    }
    document.documentElement.lang = language;
  }
  state.lastConversationsHash = '';
}

// Informa los ajustes que el shell nativo aplica (tray, badge, aceleración GPU).
function notifyShellSettings(s) {
  if (!window.conduitAPI || typeof window.conduitAPI.applyShellSettings !== 'function') return;
  try {
    const result = window.conduitAPI.applyShellSettings({
      minimize_to_tray: s.minimize_to_tray !== false,
      start_minimized: !!s.start_minimized,
      show_unread_badge: s.show_unread_badge !== false,
      hardware_acceleration: s.hardware_acceleration !== false,
      language: (s && s.language) || 'es',
      timezone: (s && s.timezone) || '',
    });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_) {}
}

// Formatea una hora Unix respetando la zona horaria configurada.
function formatClockTime(unixSeconds) {
  if (!unixSeconds) return '';
  const date = new Date(unixSeconds * 1000);
  const timeZone = state.timezone || '';
  if (timeZone) {
    try {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone });
    } catch (_) {}
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Refleja el total de no leídos en la bandeja/ventana del shell Tauri.
function updateUnreadBadge() {
  if (!window.conduitAPI || typeof window.conduitAPI.setUnreadBadge !== 'function') return;
  const total = (state.conversations || []).reduce((sum, c) => {
    if (!c || c.archived) return sum;
    return sum + (Number(c.unread_count) || 0);
  }, 0);
  if (state.lastUnreadBadge === total) return;
  state.lastUnreadBadge = total;
  try {
    const result = window.conduitAPI.setUnreadBadge(total);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_) {}
}

async function saveSettingsFromForm() {
  const updated = {
    language: document.getElementById('setting-language').value,
    timezone: document.getElementById('setting-timezone').value,
    theme: document.getElementById('setting-theme').value,
    message_font_size: parseInt(document.getElementById('setting-font-size').value, 10) || 15,
    download_directory: document.getElementById('setting-download-dir').value,
    spellcheck_enabled: document.getElementById('setting-spellcheck-enabled').checked,
    spellcheck_language: document.getElementById('setting-spellcheck-language').value,
    notifications_enabled: document.getElementById('setting-notifications-enabled').checked,
    notify_preview: document.getElementById('setting-notify-preview').checked,
    notify_sound: document.getElementById('setting-notify-sound').checked,
    notify_flash_taskbar: document.getElementById('setting-notify-flash').checked,
    show_unread_badge: document.getElementById('setting-show-badge').checked,
    enable_markdown: document.getElementById('setting-enable-markdown').checked,
    compact_message_mode: document.getElementById('setting-compact-mode') ? document.getElementById('setting-compact-mode').checked : false,
    start_minimized: document.getElementById('setting-start-minimized') ? document.getElementById('setting-start-minimized').checked : false,
    auto_download_media: document.getElementById('setting-auto-media').checked,
    auto_download_documents: document.getElementById('setting-auto-docs').checked,
    minimize_to_tray: document.getElementById('setting-minimize-tray').checked,
    hardware_acceleration: document.getElementById('setting-hardware-accel').checked
  };

  try {
    const saved = await window.conduitAPI.updateSettings(updated);
    state.settings = saved || updated;
    applySettingsUI(state.settings);
    alert('✅ Configuraciones guardadas y aplicadas.');
  } catch (e) {
    alert('Error guardando configuraciones: ' + e.message);
  }
}

// Re-render diferido del chat activo: agrupa una ráfaga de historial en un solo
// render y conserva la posición visual del usuario.
let activeRenderTimer = null;
function scheduleActiveConversationRender() {
  if (activeRenderTimer) return;
  activeRenderTimer = setTimeout(() => {
    activeRenderTimer = null;
    const cached = state.messageCache.get(state.activeConversationId);
    if (!cached || !cached.messages) return;

    const prevHeight = el.messagesContainer.scrollHeight;
    const prevTop = el.messagesContainer.scrollTop;
    renderMessages(cached.messages, false);
    el.messagesContainer.scrollTop = prevTop + (el.messagesContainer.scrollHeight - prevHeight);
    updateScrollBottomButton();
  }, 200);
}

// Un tema de foro borrado en el proveedor llega por StreamEvents como
// Type = "conversation.deleted" con el JSON de eventbus.ConversationDeleted en
// el campo genérico channel_status_update. Devuelve null si el payload no sirve.
function parseConversationDeleted(rawPayload) {
  if (typeof rawPayload !== 'string' || !rawPayload.trim()) return null;
  let payload;
  try {
    payload = JSON.parse(rawPayload);
  } catch (e) {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const conversationId = payload.conversation_id;
  if (typeof conversationId !== 'string' || !conversationId.trim()) return null;
  return {
    conversationId,
    serverId: typeof payload.server_id === 'string' ? payload.server_id : ''
  };
}

// Limpia el panel de chat cuando su conversación dejó de existir.
function renderDeletedConversationState() {
  el.messagesContainer.innerHTML = '';
  el.messagesContainer.innerHTML = `
    <div class="empty-conversation-state">
      <i class="fa-regular fa-comment-slash empty-icon"></i>
      <h3>Conversación eliminada</h3>
      <p>Este chat ya no existe: se eliminó en el proveedor.</p>
    </div>`;
  if (el.activeChatTitle) el.activeChatTitle.textContent = 'Selecciona un chat';
  if (el.activeChatSubtitle) el.activeChatSubtitle.textContent = '';
  updatePinnedBanner();
}

// Sincroniza la GUI cuando el core avisa que una conversación local ya no existe
// (por ejemplo un tema de foro de Telegram borrado en el proveedor).
function handleConversationDeleted(rawPayload) {
  const payload = parseConversationDeleted(rawPayload);
  if (!payload) {
    console.warn('Evento conversation.deleted ignorado: payload inválido.');
    return false;
  }

  const idx = state.conversations.findIndex(c => c.id === payload.conversationId);
  if (idx < 0) {
    return false; // No anunciado en esta sesión: no se toca ninguna otra conversación.
  }

  state.conversations.splice(idx, 1);
  if (state.messageCache) state.messageCache.delete(payload.conversationId);
  if (state.pinnedMessages) state.pinnedMessages.delete(payload.conversationId);

  if (state.activeConversationId === payload.conversationId) {
    state.activeConversationId = null;
    if (typeof localStorage !== 'undefined' && typeof localStorage.removeItem === 'function') {
      localStorage.removeItem('conduit_active_conversation_id');
    }
    hasReachedOldestMessage = false;
    unreadBelowCount = 0;
    updateScrollBottomButton();
    renderDeletedConversationState();
  }

  renderConversations();
  updateActiveConversationVisual();
  return true;
}

// Manejador de eventos en tiempo real gRPC
function setupRealtimeEvents() {
  window.conduitAPI.onEvent((envelope) => {
    console.log('Evento gRPC recibido:', envelope);
    // Conversación eliminada localmente (tema de foro borrado en el proveedor).
    // Se evalúa antes que channel_status_update porque comparte ese campo.
    if (envelope.type === 'conversation.deleted') {
      handleConversationDeleted(envelope.channel_status_update);
      return;
    }
    if (envelope.group_updated) {
      if (typeof handleGroupUpdatedEvent === 'function') handleGroupUpdatedEvent(envelope.group_updated);
      return;
    }
    if (envelope.auth_step_required) {
      if (typeof handleAuthStepRequiredEvent === 'function') handleAuthStepRequiredEvent(envelope.auth_step_required);
      return;
    }
    if (envelope.channel_status_update && envelope.type !== 'sync.progress') {
      const statusText = String(envelope.channel_status_update);
      checkDaemonStatus();
      loadAccounts();
      if (statusText.includes(':disconnected') || statusText.includes(':auth_error')) {
        const parts = statusText.split(':');
        const prov = parts[0] || 'Canal';
        const reason = parts.slice(2).join(':').trim();
        showConnectionBanner(reason ? `${prov} desconectado: ${reason}` : `${prov} desconectado. Revisá la cuenta.`);
      } else if (statusText.endsWith(':connected')) {
        hideConnectionBanner();
      }
      return;
    }
    if (envelope.typing) {
      const t = envelope.typing;
      const convId = t.conversation_id || t.remote_chat_id;
      if (convId) {
        state.typingByConversation = state.typingByConversation || {};
        state.typingByConversation[convId] = t.state && t.state !== 'cancel'
          ? { state: t.state, until: Number(t.until_unix) || 0 }
          : null;
        updateTypingIndicator(convId);
      }
      return;
    }
    if (envelope.presence) {
      const pr = envelope.presence;
      if (pr.user_id) {
        state.presenceByUser = state.presenceByUser || {};
        state.presenceByUser[pr.user_id] = { status: pr.status, lastSeen: Number(pr.last_seen_unix) || 0 };
      }
      return;
    }
    if (envelope.message_status_updated) {
      const st = envelope.message_status_updated;
      if (state.messageCache && state.messageCache.has(st.conversation_id)) {
        const cached = state.messageCache.get(st.conversation_id);
        if (cached && cached.messages) {
          const target = cached.messages.find(m => m.id === st.message_id || (st.remote_message_id && m.remote_message_id === st.remote_message_id));
          if (target) {
            target.status = st.status;
            if (st.remote_message_id) target.remote_message_id = st.remote_message_id;
            if (st.error) target.error = st.error;
          }
        }
      }
      if (st.conversation_id === state.activeConversationId) {
        updateMessageBubbleStatus(st.message_id, st.status, st.error);
      }
      if (st.status === 'failed') {
        showConnectionBanner(st.error ? `No se pudo enviar el mensaje: ${st.error}` : 'No se pudo enviar el mensaje.');
      }
      return;
    }
    if (envelope.message_deleted) {
      removeMessageFromDOM(envelope.message_deleted);
      if (state.messageCache && state.messageCache.has(state.activeConversationId)) {
        const cached = state.messageCache.get(state.activeConversationId);
        if (cached && cached.messages) {
          cached.messages = cached.messages.filter(m => m.id !== envelope.message_deleted && m.remote_message_id !== envelope.message_deleted);
        }
      }
      if (state.conversations && state.messageCache) {
        let convUpdated = false;
        state.conversations.forEach(conv => {
          if (state.messageCache.has(conv.id)) {
            const cached = state.messageCache.get(conv.id);
            if (cached && cached.messages) {
              const prevLen = cached.messages.length;
              cached.messages = cached.messages.filter(m => m.id !== envelope.message_deleted && m.remote_message_id !== envelope.message_deleted);
              if (cached.messages.length !== prevLen) {
                const lastMsg = cached.messages.length > 0 ? cached.messages[cached.messages.length - 1] : null;
                conv.last_message_preview = lastMsg ? (lastMsg.body || 'Adjunto') : 'Sin mensajes aún';
                convUpdated = true;
              }
            }
          }
        });
        if (convUpdated) {
          renderConversations();
        }
      }
      if (state.pinnedMessages.has(state.activeConversationId)) {
        let list = state.pinnedMessages.get(state.activeConversationId) || [];
        state.pinnedMessages.set(state.activeConversationId, list.filter(m => m.id !== envelope.message_deleted && m.remote_message_id !== envelope.message_deleted));
      }
      updatePinnedBanner();
      return;
    }
    if (envelope.type === 'sync.progress' && envelope.channel_status_update) {
      handleSyncProgressEvent(envelope.channel_status_update);
      return;
    }
    if (envelope.contact_updated && envelope.contact_updated.contact) {
      const updated = envelope.contact_updated.contact;
      const idx = state.contacts.findIndex(c => c.id === updated.id);
      if (idx >= 0) {
        state.contacts[idx] = updated;
      } else {
        state.contacts.push(updated);
      }
      invalidateAccountMapping();
      if (state.activeAccountId) renderConversations();
      scheduleContactsRender();
      if (state.activeConversationId) {
        const activeConv = state.conversations.find(c => c.id === state.activeConversationId);
        if (activeConv && (activeConv.contact_id === updated.id || activeConv.id === updated.id)) {
          const prevChannel = el.channelSelect ? el.channelSelect.value : '';
          updateChannelSelector(activeConv);
          if (el.channelSelect && prevChannel && Array.from(el.channelSelect.options).some(o => o.value === prevChannel)) {
            el.channelSelect.value = prevChannel;
          }
        }
      }
      return;
    }
    if (envelope.conversation_read) {
      const readEv = envelope.conversation_read;
      const conv = state.conversations.find(c => c.id === readEv.conversation_id);
      if (conv) {
        // Conteo restante informado por el core; si falta (proto3 omite el 0) es 0
        conv.unread_count = Number(readEv.unread_count) || 0;
        renderConversations();
      }
      return;
    }
    const msg = envelope.message_received || envelope.message_sent || envelope.message_updated;
    if (msg) {
      if (envelope.message_updated) {
        if (state.messageCache.has(msg.conversation_id)) {
          const cached = state.messageCache.get(msg.conversation_id);
          if (cached && cached.messages) {
            const idx = cached.messages.findIndex(m => (m.id && msg.id && m.id === msg.id) || (m.remote_message_id && msg.remote_message_id && m.remote_message_id === msg.remote_message_id));
            if (idx >= 0) {
              cached.messages[idx] = msg;
              if (idx === cached.messages.length - 1 && state.conversations) {
                const conv = state.conversations.find(c => c.id === msg.conversation_id);
                if (conv) {
                  conv.last_message_preview = msg.body;
                  renderConversations();
                }
              }
            }
          }
        }
        if (msg.is_pinned !== undefined) {
          let list = state.pinnedMessages.get(msg.conversation_id) || [];
          if (msg.is_pinned) {
            const idx = list.findIndex(x => (x.id && msg.id && x.id === msg.id) || (x.remote_message_id && msg.remote_message_id && x.remote_message_id === msg.remote_message_id));
            if (idx >= 0) {
              list[idx] = msg;
            } else {
              list.push(msg);
            }
          } else {
            list = list.filter(x => (x.id && msg.id ? x.id !== msg.id : true) && (x.remote_message_id && msg.remote_message_id ? x.remote_message_id !== msg.remote_message_id : true));
          }
          state.pinnedMessages.set(msg.conversation_id, list);
        }
        if (msg.conversation_id === state.activeConversationId) {
          updateMessageReactionsInDOM(msg.id, msg.reactions);
          updateMessageInDOM(msg);
          updateMessagePinnedInDOM(msg.id, msg.is_pinned);
          updatePinnedBanner();
        }
        return;
      }
      // Un mensaje viejo que llega del proveedor no es un mensaje nuevo:
      // debe insertarse en orden, no agregarse al final del chat.
      const cachedBefore = state.messageCache.get(msg.conversation_id);
      const newestBefore = cachedBefore && Array.isArray(cachedBefore.messages) && cachedBefore.messages.length
        ? cachedBefore.messages.reduce((max, m) => Math.max(max, Number(m.sent_at_unix) || 0), 0)
        : 0;
      const isHistorical = newestBefore > 0 && (Number(msg.sent_at_unix) || 0) < newestBefore;

      // 1. Actualizar el caché local del chat si existe
      if (state.messageCache.has(msg.conversation_id)) {
        const cached = state.messageCache.get(msg.conversation_id);
        if (cached && cached.messages) {
          // Evitar duplicados por id o remote_message_id o coincidencia de contenido saliente reciente
          const idx = cached.messages.findIndex(m => 
            (m.id && msg.id && m.id === msg.id) || 
            (m.remote_message_id && msg.remote_message_id && m.remote_message_id === msg.remote_message_id) ||
            (m.sender_type === msg.sender_type && m.body === msg.body && Math.abs((Number(m.sent_at_unix) || 0) - (Number(msg.sent_at_unix) || 0)) <= 5)
          );
          if (idx >= 0) {
            cached.messages[idx] = msg;
          } else {
            cached.messages.push(msg);
          }
        }
      }

      // 2. Si es el chat activo, agregarlo visualmente y gestionar scroll / leídos
      if (msg.conversation_id === state.activeConversationId && isHistorical) {
        // Historial que llega tarde: re-render en orden cronológico sin saltar la vista.
        scheduleActiveConversationRender();
        return;
      }

      if (msg.conversation_id === state.activeConversationId) {
        const wasAtBottom = isNearBottom(140);
        appendMessageBubble(msg);

        if (wasAtBottom) {
          // Si el usuario ya estaba al fondo, seguirlo automáticamente al nuevo mensaje
          scrollMessagesToBottom(true);
        } else {
          // Si el usuario estaba leyendo mensajes históricos más arriba, no mover la vista bruscamente
          // pero incrementar contador en el botón flotante
          const isOutgoing = msg.sender_type === 'USER' || msg.sender_type === 'OUTGOING' || msg.sender_type === 'me';
          if (!isOutgoing) {
            unreadBelowCount++;
          }
          updateScrollBottomButton();
        }

        // Solo se marca leído de inmediato si el usuario realmente está viendo la app;
        // si no, el mensaje entrante queda como no leído hasta recuperar foco/visibilidad.
        const isIncomingMsg = !(msg.sender_type === 'USER' || msg.sender_type === 'OUTGOING' || msg.sender_type === 'me');
        if (isIncomingMsg && !isUserViewingApp()) {
          const activeConv = state.conversations.find(c => c.id === msg.conversation_id);
          if (activeConv) activeConv.unread_count = (activeConv.unread_count || 0) + 1;
        } else {
          markActiveConversationAsRead(msg.conversation_id);
        }
      }

      // 3. Cuando alguien escribe o se envía un mensaje, actualizar conversación en memoria y refrescar lista con debounce
      const conv = state.conversations.find(c => c.id === msg.conversation_id);
      if (conv) {
        conv.last_message_at_unix = msg.sent_at_unix || Math.floor(Date.now() / 1000);
        conv.last_message_preview = msg.body;
      }
      scheduleConversationsRefresh();

      // 4. Disparar notificación nativa de escritorio y destello en barra de tareas si corresponde
      handleDesktopNotification(msg, isHistorical);
    }
  });

  // Escuchar clic en notificación del sistema operativo para abrir el chat directamente
  if (window.conduitAPI && typeof window.conduitAPI.onOpenConversation === 'function') {
    window.conduitAPI.onOpenConversation((conversationId) => {
      if (conversationId) {
        selectConversation(conversationId);
      }
    });
  }

  // Polling automático continuo de fondo para sincronizar estado de cuentas y nuevos chats
  setInterval(() => {
    if (!state.isSearching) {
      loadConversations();
    }
    // Si hay cuentas en proceso de vinculación (esperando QR), refrescarlas para actualizar imagen o estado connected
    const needsAccountRefresh = state.accounts.some(a => a.status === 'pairing' || (a.status !== 'connected' && a.qr_code));
    if (needsAccountRefresh) {
      loadAccounts();
    }
  }, 4000);
}

let conversationsRefreshTimer = null;
function scheduleConversationsRefresh() {
  if (conversationsRefreshTimer) return;
  conversationsRefreshTimer = setTimeout(() => {
    conversationsRefreshTimer = null;
    if (!state.isSearching) {
      renderConversations();
      loadConversations();
    }
  }, 250);
}

let contactsRenderTimer = null;
function scheduleContactsRender() {
  if (contactsRenderTimer) return;
  contactsRenderTimer = setTimeout(() => {
    contactsRenderTimer = null;
    renderContactsList();
  }, 150);
}

const syncProgressByProvider = new Map();
let syncHideTimer = null;
let syncDismissedByUser = false;

function handleSyncProgressEvent(rawPayload) {
  let data;
  try {
    data = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
  } catch {
    return;
  }
  if (!data || !data.provider) return;

  if (data.status === 'syncing') {
    syncDismissedByUser = false;
  }
  syncProgressByProvider.set(data.provider, {
    completed: Number(data.completed) || 0,
    total: Number(data.total) || 0,
    status: data.status || 'syncing',
  });

  let totalSum = 0;
  let completedSum = 0;
  let anySyncing = false;
  const activeProviders = [];
  syncProgressByProvider.forEach((entry, prov) => {
    totalSum += entry.total;
    completedSum += Math.min(entry.completed, entry.total);
    const isEntryDone = entry.status === 'done' || (entry.total > 0 && entry.completed >= entry.total);
    if (!isEntryDone) {
      anySyncing = true;
      activeProviders.push(prov);
    }
  });

  if (syncHideTimer) {
    clearTimeout(syncHideTimer);
    syncHideTimer = null;
  }

  const pct = totalSum > 0 ? Math.min(100, Math.round((completedSum / totalSum) * 100)) : 100;
  if (el.syncProgressBar) el.syncProgressBar.style.width = `${pct}%`;
  if (el.syncProgressCount) el.syncProgressCount.textContent = `${completedSum} / ${totalSum}`;
  if (el.syncProgressDetail) {
    el.syncProgressDetail.textContent = anySyncing
      ? `Cargando mensajes (${activeProviders.join(', ')})…`
      : 'Mensajes sincronizados';
  }

  if (el.syncProgressClose && !el.syncProgressClose._bound) {
    el.syncProgressClose._bound = true;
    el.syncProgressClose.addEventListener('click', () => {
      syncDismissedByUser = true;
      if (el.syncProgressModal) el.syncProgressModal.classList.add('hidden');
    });
  }

  if (!syncDismissedByUser && el.syncProgressModal) {
    el.syncProgressModal.classList.remove('hidden');
  }

  if (!anySyncing) {
    syncHideTimer = setTimeout(() => {
      if (el.syncProgressModal) el.syncProgressModal.classList.add('hidden');
      syncProgressByProvider.clear();
      syncHideTimer = null;
    }, 350);
  }
}

// Determina si un mensaje entrante debe disparar notificación de escritorio
function shouldNotifyMessage(msg, isHistorical) {
  if (!msg || isHistorical) return false;

  const isIncoming = !(msg.sender_type === 'USER' || msg.sender_type === 'OUTGOING' || msg.sender_type === 'me');
  if (!isIncoming) return false;

  const settings = state.settings || {};
  if (settings.notifications_enabled === false) return false;

  // Descartar mensajes si son anteriores al arranque de la app (catch-up / historial al iniciar)
  const msgSentAt = Number(msg.sent_at_unix) || 0;
  if (msgSentAt > 0 && state.appStartTime > 0 && msgSentAt < state.appStartTime - 10) {
    return false;
  }

  // Si la ventana no tiene foco o el documento está oculto, siempre notificar
  if (!isUserViewingApp()) return true;

  // Si la ventana está visible pero el mensaje es de otra conversación
  if (msg.conversation_id && msg.conversation_id !== state.activeConversationId) {
    return true;
  }

  return false;
}

// Construye el payload para la notificación respetando el modo de privacidad
function buildNotificationPayload(msg) {
  const settings = state.settings || {};
  const conv = (state.conversations || []).find(c => c.id === msg.conversation_id);

  if (settings.notify_preview === false) {
    return {
      title: 'OmniChat - Nuevo mensaje',
      body: 'Has recibido un nuevo mensaje',
      conversationId: msg.conversation_id,
      silent: settings.notify_sound === false,
    };
  }

  // Modo con vista previa completa
  let title = 'OmniChat';
  const convTitle = (conv && conv.title) ? conv.title.trim() : '';
  const senderName = (msg.sender_name || '').trim();

  if (convTitle && senderName && convTitle !== senderName) {
    title = `${senderName} en ${convTitle}`;
  } else if (senderName) {
    title = senderName;
  } else if (convTitle) {
    title = convTitle;
  }

  let body = (msg.body || '').trim();
  if (!body && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
    const firstAtt = msg.attachments[0];
    const mime = (firstAtt.mime_type || '').toLowerCase();
    const name = firstAtt.file_name || firstAtt.name || '';
    if (mime.startsWith('image/')) {
      body = '📷 Foto';
    } else if (mime.startsWith('audio/') || mime.includes('ogg') || mime.includes('opus')) {
      body = '🎤 Nota de voz';
    } else if (mime.startsWith('video/')) {
      body = '🎥 Video';
    } else {
      body = `📁 Archivo: ${name || 'adjunto'}`;
    }
  }
  if (!body) {
    body = 'Nuevo mensaje';
  }

  return {
    title,
    body,
    conversationId: msg.conversation_id,
    silent: settings.notify_sound === false,
  };
}

// Dispara la notificación y el destello en la barra de tareas
function handleDesktopNotification(msg, isHistorical) {
  if (!shouldNotifyMessage(msg, isHistorical)) return;

  const payload = buildNotificationPayload(msg);

  // Destello en barra de tareas si la ventana no tiene foco
  const settings = state.settings || {};
  if (!isUserViewingApp() && settings.notify_flash_taskbar !== false) {
    if (window.conduitAPI && typeof window.conduitAPI.flashFrame === 'function') {
      window.conduitAPI.flashFrame(true).catch(() => {});
    }
  }

  // Notificación nativa de escritorio vía el shell Tauri
  if (window.conduitAPI && typeof window.conduitAPI.showNotification === 'function') {
    window.conduitAPI.showNotification(payload).catch(() => {});
  }
}

// Búsqueda unificada: contactos/grupos arriba y mensajes abajo con nombre real
let searchDebounce = null;
function handleSearch(q) {
  clearTimeout(searchDebounce);
  const query = (q || '').trim();
  if (!query) {
    state.isSearching = false;
    el.searchClearBtn.classList.add('hidden');
    state.lastConversationsHash = '';
    loadConversations();
    return;
  }
  state.isSearching = true;
  el.searchClearBtn.classList.remove('hidden');

  searchDebounce = setTimeout(async () => {
    try {
      const qLower = query.toLowerCase();
      // 1. Contactos y grupos coincidentes por título o servidor
      const matchedChats = (state.conversations || []).filter(c => {
        const title = (c.title || '').toLowerCase();
        const serverName = (c.server_name || '').toLowerCase();
        return title.includes(qLower) || serverName.includes(qLower);
      });

      // 2. Mensajes encontrados vía RPC FTS5
      let matchedMsgs = [];
      try {
        matchedMsgs = await window.conduitAPI.searchMessages(query);
      } catch (err) {
        console.error('Error buscando mensajes:', err);
      }

      renderSearchResults(matchedChats, matchedMsgs, query);
    } catch (e) {
      console.error('Error en búsqueda:', e);
    }
  }, 300);
}

// B18: abre el chat del resultado y resalta el mensaje encontrado.
window.openSearchResult = async (conversationId, messageId) => {
  if (!conversationId) return;
  await selectConversation(conversationId);
  if (!messageId || !el.messagesContainer) return;
  const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${messageId}"]`);
  if (!row) return;
  if (typeof row.scrollIntoView === 'function') {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  row.classList.add('msg-search-highlight');
  setTimeout(() => row.classList.remove('msg-search-highlight'), 2500);
};

function renderSearchResults(matchedChats, matchedMsgs, query) {
  el.conversationList.innerHTML = '';
  const chats = matchedChats || [];
  const msgs = matchedMsgs || [];

  if (chats.length === 0 && msgs.length === 0) {
    el.conversationList.innerHTML = `<div class="loading-state">No se encontraron resultados para "${escapeHTML(query || '')}".</div>`;
    return;
  }

  // 1. Sección superior: Chats y contactos coincidentes
  if (chats.length > 0) {
    const chatHeader = document.createElement('div');
    chatHeader.className = 'search-section-header';
    chatHeader.innerHTML = `
      <span><i class="fa-solid fa-users"></i> Chats y contactos</span>
      <span class="search-section-count">${chats.length}</span>
    `;
    el.conversationList.appendChild(chatHeader);

    chats.forEach(conv => {
      renderChannelItem(conv, false);
    });
  }

  // 2. Sección inferior: Mensajes coincidentes
  if (msgs.length > 0) {
    const msgHeader = document.createElement('div');
    msgHeader.className = 'search-section-header';
    msgHeader.innerHTML = `
      <span><i class="fa-solid fa-message"></i> Mensajes</span>
      <span class="search-section-count">${msgs.length}</span>
    `;
    el.conversationList.appendChild(msgHeader);

    msgs.forEach(m => {
      const item = document.createElement('div');
      item.className = 'conversation-item search-msg-item';
      item.onclick = () => window.openSearchResult(m.conversation_id, m.id);

      const conv = (state.conversations || []).find(c => c.id === m.conversation_id);
      const convTitle = (conv && (conv.title || conv.server_name)) || m.sender_name || 'Conversación';

      const timeStr = m.sent_at_unix 
        ? new Date(m.sent_at_unix * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' +
          new Date(m.sent_at_unix * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) 
        : '';

      const provInfo = conv ? providerInfoForConversation(conv) : defaultProvider();
      const provBadge = provInfo.badge;
      const provIcon = provInfo.icon;

      item.innerHTML = `
        <div class="conv-avatar">
          <div class="conv-avatar-initial"><i class="fa-solid fa-magnifying-glass"></i></div>
          <div class="conv-badge-provider ${provBadge}"${providerBadgeStyleAttr(provInfo)}><i class="${provIcon}"></i></div>
        </div>
        <div class="conv-content">
          <div class="conv-header-row">
            <div class="conv-title">${escapeHTML(convTitle)}</div>
            <div class="conv-time">${timeStr}</div>
          </div>
          <div class="conv-snippet">${escapeHTML(m.body || '')}</div>
        </div>
      `;
      el.conversationList.appendChild(item);
    });
  }
}

// Redimensionamiento automático del input de mensaje (hasta 5 renglones)
function resizeMessageInput() {
  if (!el.messageInput) return;
  // Reseteamos altura en línea para obtener el scrollHeight intrínseco del texto
  el.messageInput.style.height = 'auto';
  
  const minHeight = 20; // 1 renglón
  const maxHeight = 100; // 5 renglones (5 * 20px)
  const currentScrollHeight = el.messageInput.scrollHeight;
  
  if (currentScrollHeight > maxHeight) {
    el.messageInput.style.height = `${maxHeight}px`;
    el.messageInput.classList.add('has-overflow');
    el.messageInput.style.overflowY = 'auto';
  } else {
    const finalHeight = Math.max(minHeight, currentScrollHeight);
    el.messageInput.style.height = `${finalHeight}px`;
    el.messageInput.classList.remove('has-overflow');
    el.messageInput.style.overflowY = 'hidden';
  }
}

// ==========================================================================
// Emoji Picker (offline curated grid, inserts at the caret position)
// ==========================================================================

const EMOJI_GROUPS = [
  {
    label: 'Faces',
    emojis: ['😀', '😃', '😄', '😁', '😆', '😅', '😂', '🤣', '😊', '🙂', '😉', '😍', '🥰', '😘', '😎', '🤩', '🥳', '🤔', '🤨', '😐', '😴', '😢', '😭', '😤', '😡', '🤯', '😱', '🤗', '🤫', '🙄']
  },
  {
    label: 'Gestures',
    emojis: ['👍', '👎', '👌', '🤌', '✌️', '🤞', '🤝', '👏', '🙌', '🙏', '💪', '👋', '🤙', '👀', '🫶', '💅']
  },
  {
    label: 'Hearts & Symbols',
    emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '💔', '💯', '🔥', '✨', '⭐', '🎉', '🎊', '✅', '❌', '⚠️', '❓', '❗', '💡', '📌', '🔗', '⏰']
  },
  {
    label: 'Nature',
    emojis: ['🌞', '🌙', '🌈', '☁️', '🌧️', '❄️', '🌊', '🌸', '🌹', '🌻', '🌳', '🌵', '🍀', '🐶', '🐱', '🦊', '🐻', '🐼', '🦁', '🐸', '🐝', '🦋']
  },
  {
    label: 'Objects',
    emojis: ['📎', '📁', '📄', '📷', '🎥', '🎧', '🎵', '🎸', '📱', '💻', '⌨️', '🖥️', '📚', '✏️', '📝', '🍕', '🍔', '☕', '🍺', '🍰', '🚀', '🏆']
  }
];

let emojiPanelActiveTab = 'emojis';
let favoriteStickersCache = [];
let stickerSearchTimer = null;

function buildStickerMediaSrc(filePath) {
  if (!filePath) return '';
  return resolvePlayableLocalMediaUrl(`local-media://${encodeURIComponent(filePath)}`);
}

async function loadFavoriteStickers(query = '') {
  const api = window.conduitAPI;
  if (!api || typeof api.listFavoriteStickers !== 'function') return [];
  try {
    const items = await api.listFavoriteStickers(String(query || '').trim());
    favoriteStickersCache = Array.isArray(items) ? items : [];
  } catch (err) {
    console.warn('Error cargando stickers favoritos:', err);
    favoriteStickersCache = [];
  }
  renderFavoriteStickersGrid(query);
  return favoriteStickersCache;
}

function renderFavoriteStickersGrid(query = '') {
  const panel = el.emojiPanel;
  if (!panel || typeof panel.querySelector !== 'function') return;
  const grid = panel.querySelector('.sticker-grid');
  if (!grid) return;
  grid.innerHTML = '';
  const items = Array.isArray(favoriteStickersCache) ? favoriteStickersCache : [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sticker-empty-state';
    empty.textContent = String(query || '').trim()
      ? 'No se encontraron stickers.'
      : 'Aún no tienes stickers favoritos. Toca ★ en cualquier sticker para guardarlo.';
    grid.appendChild(empty);
    return;
  }

  items.forEach(st => {
    const item = document.createElement('div');
    item.className = 'sticker-fav-item';
    item.title = st.tags ? `${st.name} (${st.tags})` : (st.name || 'Sticker');
    item.dataset.stickerId = st.id || '';

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'sticker-fav-send';
    const isTgs = (st.mime_type || '').toLowerCase() === 'application/x-tgsticker' ||
      String(st.file_path || st.name || '').toLowerCase().endsWith('.tgs');
    if (isTgs) {
      const icon = document.createElement('i');
      icon.className = 'fa-solid fa-note-sticky';
      sendBtn.appendChild(icon);
    } else {
      const img = document.createElement('img');
      img.className = 'sticker-fav-img';
      img.src = buildStickerMediaSrc(st.file_path);
      img.alt = st.name || 'Sticker';
      img.loading = 'lazy';
      sendBtn.appendChild(img);
    }
    sendBtn.addEventListener('click', () => sendFavoriteSticker(st));
    item.appendChild(sendBtn);

    if (Number(st.use_count || 0) > 0) {
      const badge = document.createElement('span');
      badge.className = 'sticker-fav-count';
      badge.textContent = String(st.use_count);
      item.appendChild(badge);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sticker-fav-delete';
    delBtn.title = 'Quitar de favoritos';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await deleteFavoriteStickerById(st.id);
    });
    item.appendChild(delBtn);

    grid.appendChild(item);
  });
}

async function sendFavoriteSticker(st) {
  if (!st || !st.file_path) return;
  const convId = state.activeConversationId;
  if (!convId) {
    showNotice('Abrí una conversación para enviar el sticker', true);
    return;
  }
  const api = window.conduitAPI;
  if (!api || typeof api.sendMessage !== 'function') return;
  const targetChannelId = (typeof getActiveTargetChannelId === 'function' ? getActiveTargetChannelId() : '') || '';
  const attachment = {
    file_path: st.file_path,
    file_name: st.name || 'sticker.webp',
    mime_type: st.mime_type || 'image/webp',
    file_size: Number(st.file_size || 0),
    is_animated: Boolean(st.is_animated),
  };
  try {
    await api.sendMessage(convId, '', targetChannelId, '', [attachment]);
    if (st.id && typeof api.recordFavoriteStickerUse === 'function') {
      await api.recordFavoriteStickerUse(st.id);
    }
    toggleEmojiPanel(false);
  } catch (err) {
    console.error('Error enviando sticker favorito:', err);
    showNotice(`No se pudo enviar el sticker: ${err?.message || err}`, true);
  }
}

async function deleteFavoriteStickerById(id) {
  const api = window.conduitAPI;
  if (!id || !api || typeof api.deleteFavoriteSticker !== 'function') return;
  try {
    await api.deleteFavoriteSticker(id);
    const searchInput = el.emojiPanel && el.emojiPanel.querySelector
      ? el.emojiPanel.querySelector('.sticker-search-input')
      : null;
    await loadFavoriteStickers(searchInput ? searchInput.value : '');
  } catch (err) {
    console.error('Error eliminando sticker favorito:', err);
    showNotice('No se pudo eliminar el sticker', true);
  }
}

async function saveStickerFromAttachment(btn) {
  if (!btn || !window.conduitAPI || typeof window.conduitAPI.saveFavoriteSticker !== 'function') return;
  const sourcePath = btn.getAttribute('data-sticker-path') || '';
  if (!sourcePath) {
    showNotice('Descargá el sticker primero para guardarlo como favorito', true);
    return;
  }
  const rawName = btn.getAttribute('data-sticker-name') || 'sticker.webp';
  const mimeType = btn.getAttribute('data-sticker-mime') || 'image/webp';
  const isAnimated = btn.getAttribute('data-sticker-animated') === 'true';
  let name = rawName;
  let tags = '';
  if (typeof window.prompt === 'function') {
    const input = window.prompt('Etiquetas o nombre para buscar este sticker (opcional):', '');
    if (input === null) return;
    const trimmed = String(input).trim();
    if (trimmed) {
      name = trimmed;
      tags = trimmed;
    }
  }
  try {
    await window.conduitAPI.saveFavoriteSticker(sourcePath, name, tags, mimeType, isAnimated);
    btn.classList.add('saved');
    showNotice('Sticker guardado en favoritos');
    if (emojiPanelActiveTab === 'stickers') {
      const searchInput = el.emojiPanel && el.emojiPanel.querySelector
        ? el.emojiPanel.querySelector('.sticker-search-input')
        : null;
      await loadFavoriteStickers(searchInput ? searchInput.value : '');
    }
  } catch (err) {
    console.error('Error guardando sticker favorito:', err);
    showNotice(`No se pudo guardar el sticker: ${err?.message || err}`, true);
  }
}

function setEmojiPanelTab(tab) {
  const panel = el.emojiPanel;
  if (!panel) return;
  emojiPanelActiveTab = tab === 'stickers' ? 'stickers' : 'emojis';
  if (typeof panel.querySelectorAll === 'function') {
    panel.querySelectorAll('.emoji-panel-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === emojiPanelActiveTab);
    });
  }
  const emojiBody = typeof panel.querySelector === 'function' ? panel.querySelector('.emoji-panel-body') : null;
  const stickerBody = typeof panel.querySelector === 'function' ? panel.querySelector('.sticker-panel-body') : null;
  if (emojiBody) emojiBody.classList.toggle('hidden', emojiPanelActiveTab !== 'emojis');
  if (stickerBody) stickerBody.classList.toggle('hidden', emojiPanelActiveTab !== 'stickers');
  if (emojiPanelActiveTab === 'stickers') {
    const searchInput = stickerBody && stickerBody.querySelector ? stickerBody.querySelector('.sticker-search-input') : null;
    loadFavoriteStickers(searchInput ? searchInput.value : '');
  }
}

function buildEmojiPanel() {
  const panel = el.emojiPanel;
  if (!panel || panel.dataset.built === 'true') return;

  const tabs = document.createElement('div');
  tabs.className = 'emoji-panel-tabs';
  [
    { id: 'emojis', label: 'Emojis' },
    { id: 'stickers', label: 'Stickers' }
  ].forEach(tab => {
    const tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.className = `emoji-panel-tab${tab.id === 'emojis' ? ' active' : ''}`;
    tabBtn.dataset.tab = tab.id;
    tabBtn.textContent = tab.label;
    tabBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      setEmojiPanelTab(tab.id);
    });
    tabs.appendChild(tabBtn);
  });
  panel.appendChild(tabs);

  const emojiBody = document.createElement('div');
  emojiBody.className = 'emoji-panel-body';
  EMOJI_GROUPS.forEach(group => {
    const section = document.createElement('div');
    section.className = 'emoji-group';

    const label = document.createElement('div');
    label.className = 'emoji-group-label';
    label.textContent = group.label;
    section.appendChild(label);

    const grid = document.createElement('div');
    grid.className = 'emoji-grid';
    group.emojis.forEach(emoji => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'emoji-item';
      button.textContent = emoji;
      button.title = emoji;
      button.addEventListener('click', () => insertEmojiAtCursor(emoji));
      grid.appendChild(button);
    });

    section.appendChild(grid);
    emojiBody.appendChild(section);
  });
  panel.appendChild(emojiBody);

  const stickerBody = document.createElement('div');
  stickerBody.className = 'sticker-panel-body hidden';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'sticker-search-input';
  searchInput.placeholder = 'Buscar stickers...';
  searchInput.setAttribute('aria-label', 'Buscar stickers favoritos');
  searchInput.addEventListener('input', () => {
    if (stickerSearchTimer) clearTimeout(stickerSearchTimer);
    const q = searchInput.value;
    stickerSearchTimer = setTimeout(() => {
      loadFavoriteStickers(q);
    }, 150);
  });
  stickerBody.appendChild(searchInput);

  const stickerGrid = document.createElement('div');
  stickerGrid.className = 'sticker-grid';
  stickerBody.appendChild(stickerGrid);
  panel.appendChild(stickerBody);

  panel.dataset.built = 'true';
}

function toggleEmojiPanel(force) {
  const panel = el.emojiPanel;
  if (!panel) return;
  buildEmojiPanel();
  const isOpen = !panel.classList.contains('hidden');
  const shouldOpen = force === undefined ? !isOpen : Boolean(force);
  if (shouldOpen) {
    toggleComposerToolsMenu(false);
    if (emojiPanelActiveTab === 'stickers') {
      const searchInput = typeof panel.querySelector === 'function' ? panel.querySelector('.sticker-search-input') : null;
      loadFavoriteStickers(searchInput ? searchInput.value : '');
    }
  }
  panel.classList.toggle('hidden', !shouldOpen);
}

function updateComposerToolsIndicator() {
  const dot = el.composerToolsDot;
  if (!dot) return;
  const silentActive = typeof phase5State !== 'undefined' && Boolean(phase5State && phase5State.silentSend);
  const formatVisible = Boolean(el.composerFormatBar && !el.composerFormatBar.classList.contains('hidden'));
  dot.classList.toggle('hidden', !(silentActive || formatVisible));
}

function toggleComposerFormatBar(force) {
  const bar = el.composerFormatBar;
  if (!bar) return false;
  const isVisible = !bar.classList.contains('hidden');
  const shouldShow = force === undefined ? !isVisible : Boolean(force);
  bar.classList.toggle('hidden', !shouldShow);
  if (el.btnToggleFormatBar) {
    if (typeof el.btnToggleFormatBar.setAttribute === 'function') {
      el.btnToggleFormatBar.setAttribute('aria-checked', shouldShow ? 'true' : 'false');
    }
    el.btnToggleFormatBar.classList.toggle('active', shouldShow);
  }
  updateComposerToolsIndicator();
  return shouldShow;
}

function getVisibleComposerToolItems() {
  const menu = el.composerToolsMenu;
  if (!menu || typeof menu.querySelectorAll !== 'function') return [];
  return Array.from(menu.querySelectorAll('button')).filter(item => {
    if (!item || item.disabled) return false;
    if (item.getAttribute && item.getAttribute('aria-disabled') === 'true') return false;
    if (item.classList && item.classList.contains('hidden')) return false;
    return true;
  });
}

function toggleComposerToolsMenu(force, opts) {
  const menu = el.composerToolsMenu;
  const trigger = el.btnComposerTools;
  if (!menu) return false;
  const isOpen = !menu.classList.contains('hidden');
  const shouldOpen = force === undefined ? !isOpen : Boolean(force);
  if (shouldOpen && el.emojiPanel && !el.emojiPanel.classList.contains('hidden')) {
    el.emojiPanel.classList.add('hidden');
  }
  menu.classList.toggle('hidden', !shouldOpen);
  if (trigger && typeof trigger.setAttribute === 'function') {
    trigger.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  }
  if (shouldOpen && opts && opts.focusFirst) {
    const items = getVisibleComposerToolItems();
    if (items.length > 0 && typeof items[0].focus === 'function') {
      items[0].focus();
    }
  } else if (!shouldOpen && opts && opts.restoreFocus && trigger && typeof trigger.focus === 'function') {
    trigger.focus();
  }
  return shouldOpen;
}

// Inserta el emoji en la posición del cursor (o reemplazando la selección activa).
function insertEmojiAtCursor(emoji) {
  const input = el.messageInput;
  if (!input) return;
  const value = input.value || '';
  const hasSelection = typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number';
  const start = hasSelection ? input.selectionStart : value.length;
  const end = hasSelection ? input.selectionEnd : start;

  input.value = value.slice(0, start) + emoji + value.slice(end);
  const caret = start + emoji.length;
  if (hasSelection) {
    input.selectionStart = caret;
    input.selectionEnd = caret;
  }
  if (typeof input.focus === 'function') input.focus();
  resizeMessageInput();
}

function setupComposerMediaListeners() {
  if (el.composerToolsMenu) el.composerToolsMenu.classList.add('hidden');
  if (el.composerFormatBar) el.composerFormatBar.classList.add('hidden');
  updateComposerToolsIndicator();

  if (el.btnComposerTools) {
    el.btnComposerTools.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      toggleComposerToolsMenu();
    });
    el.btnComposerTools.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        toggleComposerToolsMenu(true, { focusFirst: true });
      } else if (e.key === 'Enter' || e.key === ' ') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        toggleComposerToolsMenu(undefined, { focusFirst: true });
      }
    });
  }

  if (el.composerToolsMenu) {
    const group = el.composerToolsMenu.querySelector ? el.composerToolsMenu.querySelector('.composer-tools-list') : null;
    const hasFocusGroup = typeof HTMLElement !== 'undefined' && HTMLElement.prototype && 'focusGroup' in HTMLElement.prototype;
    if (group && !hasFocusGroup) {
      if (typeof group.setAttribute === 'function') group.setAttribute('role', 'menu');
      if (typeof group.querySelectorAll === 'function') {
        group.querySelectorAll('button').forEach(item => {
          if (item && (!item.getAttribute || !item.getAttribute('role')) && typeof item.setAttribute === 'function') {
            item.setAttribute('role', 'menuitem');
          }
        });
      }
      group.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          toggleComposerToolsMenu(false);
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const items = getVisibleComposerToolItems();
        if (items.length === 0) return;
        const current = items.indexOf(document.activeElement);
        let nextIdx = 0;
        if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = items.length - 1;
        } else if (current < 0) {
          nextIdx = e.key === 'ArrowUp' ? items.length - 1 : 0;
        } else {
          nextIdx = (current + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        }
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof items[nextIdx].focus === 'function') items[nextIdx].focus({ preventScroll: true });
      });
    }
  }

  if (el.btnAttachFile) {
    el.btnAttachFile.addEventListener('click', () => {
      toggleComposerToolsMenu(false);
      pickAttachmentsWithDialog();
    });
  }

  if (el.btnCreatePoll) {
    el.btnCreatePoll.addEventListener('click', () => {
      toggleComposerToolsMenu(false);
      window.openCreatePollModal();
    });
  }

  if (el.btnShareLocation) {
    el.btnShareLocation.addEventListener('click', () => {
      toggleComposerToolsMenu(false);
      shareCurrentLocation();
    });
  }

  if (el.btnShareContact) {
    el.btnShareContact.addEventListener('click', () => {
      toggleComposerToolsMenu(false);
      shareActiveContact();
    });
  }

  if (el.btnToggleFormatBar) {
    el.btnToggleFormatBar.addEventListener('click', () => {
      toggleComposerFormatBar();
    });
    el.btnToggleFormatBar.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        toggleComposerFormatBar();
        toggleComposerToolsMenu(false, { restoreFocus: true });
      }
    });
  }

  const scheduleBtn = document.getElementById('btn-schedule-message');
  if (scheduleBtn) {
    scheduleBtn.addEventListener('click', () => toggleComposerToolsMenu(false));
  }

  const interactiveBtn = document.getElementById('btn-interactive-message');
  if (interactiveBtn) {
    interactiveBtn.addEventListener('click', () => toggleComposerToolsMenu(false));
  }

  const silentBtn = document.getElementById('btn-silent-message');
  if (silentBtn) {
    silentBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof toggleSilentSend === 'function') toggleSilentSend();
        toggleComposerToolsMenu(false, { restoreFocus: true });
      }
    });
  }

  if (el.btnEmojiPicker) {
    el.btnEmojiPicker.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      toggleEmojiPanel();
    });
  }

  if (el.btnRecordAudio) {
    el.btnRecordAudio.addEventListener('click', () => {
      if (state.audioRecorder && state.audioRecorder.isRecording) {
        cancelVoiceRecording();
      } else {
        startVoiceRecording();
      }
    });
  }

  if (el.btnVoiceCancel) {
    el.btnVoiceCancel.addEventListener('click', cancelVoiceRecording);
  }

  if (el.btnVoiceSend) {
    el.btnVoiceSend.addEventListener('click', stopAndSendVoiceRecording);
  }

  if (el.voiceRecorderBar) {
    el.voiceRecorderBar.classList.add('hidden');
  }

  if (el.composer) {
    el.composer.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    el.composer.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = extractFilesFromDataTransfer(e && e.dataTransfer);
      if (files.length > 0) {
        addFilesFromFileList(files);
      }
    });
  }

  renderPendingAttachments();
}

// ==========================================================================
// Grabador de Notas de Voz (Voice Recorder)
// ==========================================================================

function formatRecordingTime(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getSupportedAudioMimeType() {
  if (typeof window === 'undefined' || !window.MediaRecorder || typeof window.MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg'
  ];
  for (const mime of candidates) {
    if (window.MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

async function startVoiceRecording() {
  if (!state.activeConversationId) {
    alert('Selecciona una conversación para grabar una nota de voz.');
    return;
  }
  if (state.audioRecorder && state.audioRecorder.isRecording) {
    return;
  }
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    alert('Tu sistema o navegador no soporta grabación de audio.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = getSupportedAudioMimeType();
    const options = mimeType ? { mimeType } : undefined;
    const recorder = new MediaRecorder(stream, options);

    state.audioRecorder = {
      stream,
      mediaRecorder: recorder,
      chunks: [],
      timerInterval: null,
      startTime: Date.now(),
      isRecording: true
    };

    recorder.ondataavailable = (e) => {
      if (e && e.data && e.data.size > 0) {
        state.audioRecorder.chunks.push(e.data);
      }
    };

    recorder.start(100);

    // Ajustes visuales en el compositor
    if (el.messageInput) el.messageInput.style.display = 'none';
    if (el.voiceRecorderBar) el.voiceRecorderBar.classList.remove('hidden');
    if (el.btnRecordAudio) el.btnRecordAudio.classList.add('recording');
    if (el.btnSend) el.btnSend.style.display = 'none';
    if (el.voiceRecorderTimer) el.voiceRecorderTimer.textContent = '00:00';

    state.audioRecorder.timerInterval = setInterval(() => {
      if (!state.audioRecorder || !state.audioRecorder.isRecording) return;
      const elapsed = Math.floor((Date.now() - state.audioRecorder.startTime) / 1000);
      if (el.voiceRecorderTimer) {
        el.voiceRecorderTimer.textContent = formatRecordingTime(elapsed);
      }
    }, 500);
  } catch (err) {
    console.error('Error al iniciar grabación de audio:', err);
    alert(`No se pudo acceder al micrófono: ${err.message || err.name}`);
  }
}

function cancelVoiceRecording() {
  if (!state.audioRecorder || !state.audioRecorder.isRecording) return;

  if (state.audioRecorder.timerInterval) {
    clearInterval(state.audioRecorder.timerInterval);
  }

  const recorder = state.audioRecorder.mediaRecorder;
  if (recorder && recorder.state !== 'inactive') {
    recorder.onstop = null;
    try { recorder.stop(); } catch (_) {}
  }

  if (state.audioRecorder.stream) {
    try {
      state.audioRecorder.stream.getTracks().forEach(t => t.stop());
    } catch (_) {}
  }

  state.audioRecorder = {
    stream: null,
    mediaRecorder: null,
    chunks: [],
    timerInterval: null,
    startTime: 0,
    isRecording: false
  };

  // Restaurar UI del compositor
  if (el.voiceRecorderBar) el.voiceRecorderBar.classList.add('hidden');
  if (el.messageInput) el.messageInput.style.display = '';
  if (el.btnSend) el.btnSend.style.display = '';
  if (el.btnRecordAudio) el.btnRecordAudio.classList.remove('recording');
}

async function stopAndSendVoiceRecording() {
  if (!state.audioRecorder || !state.audioRecorder.isRecording) return;

  if (state.audioRecorder.timerInterval) {
    clearInterval(state.audioRecorder.timerInterval);
  }

  const stream = state.audioRecorder.stream;
  const recorder = state.audioRecorder.mediaRecorder;
  const chunks = state.audioRecorder.chunks;

  // Restaurar UI inmediatamente
  state.audioRecorder.isRecording = false;
  if (el.voiceRecorderBar) el.voiceRecorderBar.classList.add('hidden');
  if (el.messageInput) el.messageInput.style.display = '';
  if (el.btnSend) el.btnSend.style.display = '';
  if (el.btnRecordAudio) el.btnRecordAudio.classList.remove('recording');

  return new Promise((resolve) => {
    const finish = async () => {
      if (stream) {
        try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
      }

      state.audioRecorder = {
        stream: null,
        mediaRecorder: null,
        chunks: [],
        timerInterval: null,
        startTime: 0,
        isRecording: false
      };

      if (!chunks || chunks.length === 0) {
        resolve(null);
        return;
      }

      const mimeType = (recorder && recorder.mimeType) || 'audio/webm';
      const audioBlob = new Blob(chunks, { type: mimeType });
      if (audioBlob.size === 0) {
        resolve(null);
        return;
      }

      try {
        const buffer = await audioBlob.arrayBuffer();
        let voiceFile = null;
        if (window.conduitAPI && typeof window.conduitAPI.saveVoiceNote === 'function') {
          voiceFile = await window.conduitAPI.saveVoiceNote(buffer, mimeType);
        }

        if (!voiceFile || !voiceFile.path) {
          const ext = mimeType.includes('ogg') ? '.ogg' : '.webm';
          const fileName = `voice-note-${Date.now()}${ext}`;
          const filePath = await window.conduitAPI.saveTempAttachment(buffer, fileName);
          if (!filePath) {
            alert('Error al guardar el archivo temporal de audio.');
            resolve(null);
            return;
          }
          voiceFile = {
            path: filePath,
            name: fileName,
            mimeType: mimeType,
            size: audioBlob.size
          };
        }

        const voiceAttachment = {
          file_path: voiceFile.path,
          file_name: voiceFile.name,
          mime_type: voiceFile.mimeType || mimeType,
          file_size: voiceFile.size || audioBlob.size,
          path: voiceFile.path,
          name: voiceFile.name,
          size: voiceFile.size || audioBlob.size,
          mime: voiceFile.mimeType || mimeType
        };

        const body = el.messageInput.value.trim();
        const targetChannel = el.channelSelect.value;
        const replyToId = state.activeReply ? state.activeReply.id : '';
        el.messageInput.value = '';
        resizeMessageInput();
        clearReply();

        const sentMsg = await window.conduitAPI.sendMessage(
          state.activeConversationId,
          body,
          targetChannel,
          replyToId,
          [voiceAttachment]
        );

        if (sentMsg) {
          if (state.messageCache.has(state.activeConversationId)) {
            const cached = state.messageCache.get(state.activeConversationId);
            if (cached && cached.messages && !cached.messages.some(m => m.id === sentMsg.id)) {
              cached.messages.push(sentMsg);
            }
          }
          appendMessageBubble(sentMsg);
          scrollMessagesToBottom();

          const conv = state.conversations.find(c => c.id === state.activeConversationId);
          if (conv) {
            conv.last_message_at_unix = sentMsg.sent_at_unix || Math.floor(Date.now() / 1000);
            conv.last_message_preview = sentMsg.body || '🎤 Nota de voz';
            if (sentMsg.channel_id) {
              conv.active_channel_id = sentMsg.channel_id;
              updateChannelSelector(conv);
            }
            renderConversations();
          }
          loadConversations();
        }
        resolve(sentMsg);
      } catch (err) {
        console.error('Error enviando nota de voz:', err);
        alert(`Error enviando nota de voz: ${err.message}`);
        resolve(null);
      }
    };

    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch (err) {
        finish();
      }
    } else {
      finish();
    }
  });
}

function setupEmojiPicker() {
  buildEmojiPanel();
  if (el.emojiPanel) el.emojiPanel.classList.add('hidden');

  document.addEventListener('click', (e) => {
    if (el.composerToolsMenu && !el.composerToolsMenu.classList.contains('hidden')) {
      const insideMenu = el.composerToolsMenu.contains && el.composerToolsMenu.contains(e.target);
      const onTrigger = el.btnComposerTools && (e.target === el.btnComposerTools || (el.btnComposerTools.contains && el.btnComposerTools.contains(e.target)));
      if (!insideMenu && !onTrigger) {
        toggleComposerToolsMenu(false);
      }
    }
    if (el.emojiPanel && !el.emojiPanel.classList.contains('hidden')) {
      if (!el.emojiPanel.contains || (!el.emojiPanel.contains(e.target) && (!el.btnEmojiPicker || e.target !== el.btnEmojiPicker))) {
        toggleEmojiPanel(false);
      }
    }
    // Cerrar popups de reacciones rápidas si se hace clic afuera
    if (el.messagesContainer) {
      el.messagesContainer.querySelectorAll('.quick-reaction-popup:not(.hidden)').forEach(p => {
        if (p.contains && !p.contains(e.target) && (!e.target.closest || !e.target.closest('.btn-action-react'))) {
          p.classList.add('hidden');
        }
      });
    }
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'f' && state.activeConversationId) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      openInChatSearch();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'k') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (el.chatSearchInput && typeof el.chatSearchInput.focus === 'function') el.chatSearchInput.focus();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[1-9]$/.test(String(e.key))) {
      const shortcutTarget = visibleConversationsForShortcuts()[Number(e.key) - 1];
      if (shortcutTarget) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        selectConversation(shortcutTarget.id);
      }
      return;
    }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (cycleConversationShortcut(e.key === 'ArrowUp' ? -1 : 1) && typeof e.preventDefault === 'function') {
        e.preventDefault();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (el.composerToolsMenu && !el.composerToolsMenu.classList.contains('hidden')) {
        toggleComposerToolsMenu(false, { restoreFocus: true });
        return;
      }
      if (state.pollVoters && state.pollVoters.open) {
        window.closePollVotersModal();
        return;
      }
      if (state.conversationMenu.open) {
        closeConversationMenu();
        return;
      }
      if (state.inChatSearch.open) {
        closeInChatSearch();
        return;
      }
      if (state.infoPanel.open) {
        closeInfoPanel();
        return;
      }
      if (state.audioRecorder && state.audioRecorder.isRecording) {
        cancelVoiceRecording();
      }
      if (el.emojiPanel && !el.emojiPanel.classList.contains('hidden')) {
        toggleEmojiPanel(false);
      }
      if (el.forwardModal && !el.forwardModal.classList.contains('hidden')) {
        closeForwardModal();
      }
      if (el.messagesContainer) {
        el.messagesContainer.querySelectorAll('.quick-reaction-popup:not(.hidden)').forEach(p => {
          p.classList.add('hidden');
        });
      }
    }
  });
}

// Event Listeners y Switch de Vistas
function setupEventListeners() {
  el.btnSend.addEventListener('click', handleSendMessage);
  if (el.btnCancelReply) {
    el.btnCancelReply.addEventListener('click', clearReply);
  }
  if (el.btnCancelEdit) {
    el.btnCancelEdit.addEventListener('click', cancelEditMessage);
  }
  
  // Eventos para auto-expandir dinámicamente el cuadro de texto
  el.messageInput.addEventListener('input', () => {
    resizeMessageInput();
    if (state.activeConversationId) {
      const value = String(el.messageInput.value || '');
      if (value.trim() !== '') {
        notifyTypingToProvider(state.activeConversationId);
      }
      scheduleDraftSave(state.activeConversationId, value);
    }
  });
  // Pegar: además de redimensionar, adjunta los archivos del portapapeles.
  // Si el webview (WebKitGTK) limpia clipboardData.files/items al pegar una
  // imagen en memoria y no hay texto plano, consulta el fallback nativo.
  el.messageInput.addEventListener('paste', async (e) => {
    setTimeout(resizeMessageInput, 0);
    const files = extractFilesFromDataTransfer(e && e.clipboardData);
    if (files.length > 0) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      await addFilesFromFileList(files);
      return;
    }
    const text = e && e.clipboardData && typeof e.clipboardData.getData === 'function'
      ? e.clipboardData.getData('text/plain')
      : '';
    if (!text && window.conduitAPI && typeof window.conduitAPI.readClipboardMedia === 'function') {
      try {
        const nativeFiles = await window.conduitAPI.readClipboardMedia();
        if (Array.isArray(nativeFiles) && nativeFiles.length > 0) {
          nativeFiles.forEach(file => addPendingAttachment(file));
        }
      } catch (err) {
        console.error('Could not read clipboard media:', err);
      }
    }
  });
  el.messageInput.addEventListener('cut', () => setTimeout(resizeMessageInput, 0));

  setupComposerMediaListeners();
  setupEmojiPicker();

  // Panel de información de contacto / grupo
  if (el.btnChatInfo) {
    el.btnChatInfo.addEventListener('click', () => openActiveConversationInfo(el.btnChatInfo));
  }
  if (el.btnChatInfoClose) {
    el.btnChatInfoClose.addEventListener('click', closeInfoPanel);
  }
  if (el.chatInfoBackdrop) {
    el.chatInfoBackdrop.addEventListener('click', closeInfoPanel);
  }
  if (el.contactsList) {
    el.contactsList.addEventListener('click', handleContactsListClick);
  }

  // Listeners para el modal de reenvío
  if (el.forwardBtnClose) {
    el.forwardBtnClose.addEventListener('click', closeForwardModal);
  }
  if (el.forwardModal) {
    el.forwardModal.addEventListener('click', (e) => {
      if (e.target === el.forwardModal) {
        closeForwardModal();
      }
    });
  }
  if (el.forwardSearchInput) {
    el.forwardSearchInput.addEventListener('input', (e) => {
      filterForwardConversations(e.target.value);
    });
  }
  
  el.messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  });

  // Paginación infinita hacia arriba y actualización de botón de scroll
  el.messagesContainer.addEventListener('scroll', () => {
    // 1. Paginación infinita: detectar cuando el usuario hace scroll hacia arriba (tope superior)
    if (el.messagesContainer.scrollTop <= 80) {
      loadOlderMessages();
    }
    // 2. Control dinámico del botón flotante para volver al último mensaje
    updateScrollBottomButton();
    // 3. Si el usuario scrolleó de vuelta al fondo, marcar leídos en conduitd
    if (isNearBottom(60) && state.activeConversationId) {
      markActiveConversationAsRead(state.activeConversationId);
    }
  });

  // Al recuperar foco o visibilidad, apagar destello de barra de tareas y marcar leído lo que quedó pendiente en la conversación activa
  const markIfViewingAtBottom = () => {
    if (window.conduitAPI && typeof window.conduitAPI.flashFrame === 'function') {
      window.conduitAPI.flashFrame(false).catch(() => {});
    }
    if (state.activeConversationId && isUserViewingApp() && isNearBottom(60)) {
      markActiveConversationAsRead(state.activeConversationId);
    }
  };
  window.addEventListener('focus', markIfViewingAtBottom);
  document.addEventListener('visibilitychange', markIfViewingAtBottom);

  // Botón flotante para descender al último mensaje con animación suave
  if (el.btnScrollBottom) {
    el.btnScrollBottom.addEventListener('click', () => {
      scrollMessagesToBottom(true);
      if (state.activeConversationId) {
        markActiveConversationAsRead(state.activeConversationId);
      }
    });
  }

  el.chatSearchInput.addEventListener('input', (e) => handleSearch(e.target.value.trim()));
  el.searchClearBtn.addEventListener('click', () => {
    el.chatSearchInput.value = '';
    handleSearch('');
  });

  el.btnRefreshChats.addEventListener('click', loadConversations);

  if (el.btnRestartApp) {
    el.btnRestartApp.addEventListener('click', async () => {
      const ok = confirm('¿Deseas reiniciar la aplicación y el demonio conduitd?');
      if (ok && window.conduitAPI.restartApp) {
        await window.conduitAPI.restartApp();
      }
    });
  }

  if (el.btnSettingRestartApp) {
    el.btnSettingRestartApp.addEventListener('click', async () => {
      const ok = confirm('¿Deseas reiniciar la aplicación y el demonio conduitd?');
      if (ok && window.conduitAPI.restartApp) {
        await window.conduitAPI.restartApp();
      }
    });
  }

  if (el.daemonStatusIndicator) {
    el.daemonStatusIndicator.addEventListener('click', async () => {
      if (!window.conduitAPI || !window.conduitAPI.restartDaemon) return;
      if (!confirm('¿Reiniciar el demonio conduitd?')) return;
      try {
        const res = await window.conduitAPI.restartDaemon();
        if (res && res.success) {
          await checkDaemonStatus();
          await loadConversations();
        } else {
          showConnectionBanner('Error al reiniciar conduitd: ' + (res ? res.error : 'desconocido'));
        }
      } catch (err) {
        showConnectionBanner('Error al reiniciar conduitd: ' + (err.message || err));
      }
    });
  }

  if (el.btnSettingRestartDaemon) {
    el.btnSettingRestartDaemon.addEventListener('click', async () => {
      if (!window.conduitAPI.restartDaemon) return;
      try {
        el.btnSettingRestartDaemon.disabled = true;
        el.btnSettingRestartDaemon.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Reiniciando...';
        const res = await window.conduitAPI.restartDaemon();
        if (res && res.success) {
          await checkDaemonStatus();
          await loadConversations();
          alert('Demonio conduitd reiniciado exitosamente.');
        } else {
          alert('Error al reiniciar conduitd: ' + (res ? res.error : 'desconocido'));
        }
      } catch (err) {
        alert('Error al reiniciar conduitd: ' + err.message);
      } finally {
        el.btnSettingRestartDaemon.disabled = false;
        el.btnSettingRestartDaemon.innerHTML = '<i class="fa-solid fa-rotate"></i> Reiniciar Demonio';
      }
    });
  }

  el.filterChips.forEach(chip => {
    chip.addEventListener('click', () => {
      el.filterChips.forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      state.activeFilter = chip.dataset.filter;
      renderConversations();
    });
  });

  // Vistas
  el.tabAllConvs.addEventListener('click', () => {
    state.activeAccountId = null;
    state.activeServerId = null;
    setActiveSidebarPill(el.tabAllConvs);
    showView('view-chat');
    renderConversations();
  });

  el.btnOpenAccounts.addEventListener('click', () => {
    setActiveSidebarPill(el.btnOpenAccounts);
    showView('view-accounts');
  });

  const btnShowAddAcc = document.getElementById('btn-show-add-account-form');
  const addAccBox = document.getElementById('add-account-box');
  const btnCancelAddAcc = document.getElementById('btn-cancel-add-account');
  const btnSubmitAddAcc = document.getElementById('btn-submit-add-account');

  if (btnShowAddAcc && addAccBox) {
    btnShowAddAcc.addEventListener('click', () => {
      addAccBox.classList.remove('hidden');
      syncAccountCredentialFields();
    });
    btnCancelAddAcc.addEventListener('click', () => addAccBox.classList.add('hidden'));
    if (el.newAccountProvider) {
      el.newAccountProvider.addEventListener('change', syncAccountCredentialFields);
    }
    syncAccountCredentialFields();
    btnSubmitAddAcc.addEventListener('click', async () => {
      // El valor es el nombre del enum del manifiesto (o un número en entornos sin manifiestos).
      const rawProvider = el.newAccountProvider.value;
      const provVal = /^\d+$/.test(rawProvider) ? parseInt(rawProvider, 10) : rawProvider;
      const labelVal = el.newAccountLabel.value.trim();
      const identVal = el.newAccountIdentifier.value.trim() || 'default';
      const credentials = buildAccountCredentials();

      if (!labelVal) {
        alert('Ingresa una etiqueta para identificar la cuenta.');
        return;
      }
      const missingField = missingRequiredCredential();
      if (missingField) {
        alert(`Completa el campo obligatorio: ${missingField}`);
        return;
      }

      try {
        const createdAcc = await window.conduitAPI.addAccount(provVal, labelVal, identVal, credentials);
        if (createdAcc) {
          // Intentar conectar inmediatamente: el core reporta error o modo demostración en la cuenta
          await window.conduitAPI.connectAccount(createdAcc.id);
        }
        addAccBox.classList.add('hidden');
        el.newAccountLabel.value = '';
        el.newAccountIdentifier.value = '';
        resetAccountCredentialFields();
        await loadAccounts();
        await loadConversations();
      } catch (err) {
        alert('Error registrando cuenta: ' + err.message);
      }
    });
  }

  // Vistas de Contactos
  if (el.btnContacts) {
    el.btnContacts.addEventListener('click', () => {
      setActiveSidebarPill(el.btnContacts);
      loadContacts();
      showView('view-contacts');
    });
  }

  if (el.contactsSearchInput) {
    el.contactsSearchInput.addEventListener('input', () => {
      renderContactsList();
    });
  }

  if (el.btnSyncContacts) {
    el.btnSyncContacts.addEventListener('click', () => {
      syncAllContacts();
    });
  }

  el.btnPlugins.addEventListener('click', async () => {
    setActiveSidebarPill(el.btnPlugins);
    showView('view-plugins');
    if (window.conduitAPI && window.conduitAPI.markPluginsSeen) {
      try {
        await window.conduitAPI.markPluginsSeen();
        (state.plugins || []).forEach(p => { p.is_new = false; });
        updatePluginsBadge();
        renderPlugins();
      } catch (err) {
        console.error('Error markPluginsSeen:', err);
      }
    }
  });

  if (el.btnInstallCustomPlugin) {
    el.btnInstallCustomPlugin.addEventListener('click', async () => {
      const repo = el.pluginCustomRepoInput ? el.pluginCustomRepoInput.value.trim() : '';
      if (!repo) return;
      el.btnInstallCustomPlugin.disabled = true;
      try {
        const res = await window.conduitAPI.installPlugin(repo);
        if (res && res.success === false) {
          showPluginsFeedback(res.message || 'Error al instalar plugin', true);
        } else {
          showPluginsFeedback(res && res.message ? res.message : `Plugin ${repo} instalado.`);
          if (el.pluginCustomRepoInput) el.pluginCustomRepoInput.value = '';
        }
        await loadPlugins();
      } catch (e) {
        showPluginsFeedback('Error al instalar plugin: ' + e.message, true);
      } finally {
        el.btnInstallCustomPlugin.disabled = false;
      }
    });
  }

  if (el.btnUpdateAllPlugins) {
    el.btnUpdateAllPlugins.addEventListener('click', async () => {
      el.btnUpdateAllPlugins.disabled = true;
      try {
        const res = await window.conduitAPI.updatePlugin('', true);
        if (res && res.success === false) {
          showPluginsFeedback(res.message || 'Error al actualizar plugins', true);
        } else {
          showPluginsFeedback(res && res.message ? res.message : 'Plugins actualizados.');
        }
        await loadPlugins();
      } catch (e) {
        showPluginsFeedback('Error al actualizar plugins: ' + e.message, true);
      } finally {
        updatePluginsBadge();
      }
    });
  }

  if (el.btnCheckPluginUpdates) {
    el.btnCheckPluginUpdates.addEventListener('click', async () => {
      el.btnCheckPluginUpdates.disabled = true;
      try {
        const res = await window.conduitAPI.checkUpdates(true);
        if (res && Array.isArray(res.plugins)) {
          state.plugins = res.plugins;
          updatePluginsBadge();
          renderPlugins();
        }
        showPluginsFeedback('Catálogo de plugins verificado.');
      } catch (e) {
        showPluginsFeedback('Error al verificar actualizaciones: ' + e.message, true);
      } finally {
        el.btnCheckPluginUpdates.disabled = false;
      }
    });
  }

  el.btnSettings.addEventListener('click', () => {
    setActiveSidebarPill(el.btnSettings);
    loadSettings();
    loadAboutInfo();
    showView('view-settings');
  });

  if (el.btnCheckUpdates) {
    el.btnCheckUpdates.addEventListener('click', () => {
      checkForUpdates(true);
    });
  }

  const btnSaveSettings = document.getElementById('btn-save-settings');
  if (btnSaveSettings) {
    btnSaveSettings.addEventListener('click', saveSettingsFromForm);
  }
  wireComposerFormatBar();

  document.querySelectorAll('.btn-close-panel').forEach(btn => {
    btn.addEventListener('click', closeSidePanelToChat);
  });
}

// Cierra una vista de administración volviendo al chat, sin pisar el filtro de cuenta.
function closeSidePanelToChat() {
  document.querySelectorAll('.provider-pill').forEach(p => p.classList.remove('active'));
  if (state.activeAccountId) {
    renderAccountsSidebar();
  } else {
    setActiveSidebarPill(el.tabAllConvs);
  }
  showView('view-chat');
}

function setActiveSidebarPill(pill) {
  document.querySelectorAll('.provider-pill').forEach(p => p.classList.remove('active'));
  pill.classList.add('active');
}

function showView(viewId) {
  // Cambiar de vista cierra el drawer de detalles; volver al chat no.
  if (viewId !== 'view-chat' && state.infoPanel && state.infoPanel.open) closeInfoPanel();
  document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
  const target = document.getElementById(viewId);
  if (target) target.classList.add('active');
}

function cssEscapeId(value) {
  const text = String(value == null ? '' : value);
  if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') {
    return CSS.escape(text);
  }
  return text.replace(/["\\]/g, '\\$&');
}

function escapeHTML(str) {
  return str.replace(/[&<>'"]/g, 
    tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
  );
}

// Obtener iniciales de dos letras (nombre y apellido) o fallback
function getInitials(name) {
  if (!name || typeof name !== 'string') return '??';
  // Limpiar caracteres especiales de prefijos (ej. emojis, arrobas, números) si los hay
  const cleanName = name.trim();
  if (!cleanName) return '??';
  const parts = cleanName.split(/\s+/).filter(p => p.length > 0);
  if (parts.length >= 2) {
    const first = parts[0].charAt(0).toUpperCase();
    const second = parts[parts.length - 1].charAt(0).toUpperCase();
    return first + second;
  }
  if (parts.length === 1 && parts[0].length >= 2) {
    return parts[0].substring(0, 2).toUpperCase();
  }
  return cleanName.substring(0, 1).toUpperCase();
}

function normalizeAvatarURL(avatarUrl) {
  if (!avatarUrl || typeof avatarUrl !== 'string') return '';
  const trimmed = avatarUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    return `local-media://${encodeURIComponent(trimmed.slice(7))}`;
  }
  if (trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return `local-media://${encodeURIComponent(trimmed)}`;
  }
  return trimmed;
}

// Genera el contenido interno de un avatar: imagen si existe, o iniciales con soporte onerror
function getAvatarHTML(avatarUrl, name, fallbackIcon = '') {
  const initials = getInitials(name);
  const normalized = normalizeAvatarURL(avatarUrl);
  if (normalized) {
    const safeUrl = escapeHTML(normalized);
    const safeInitials = escapeHTML(initials);
    return `<img src="${safeUrl}" alt="${safeInitials}" onerror="this.onerror=null; this.parentElement.innerHTML='<span>${safeInitials}</span>';">`;
  }
  if (fallbackIcon) {
    return fallbackIcon;
  }
  return `<span>${escapeHTML(initials)}</span>`;
}

// ==========================================================================
// Multimedia Rendering & Lightbox Viewer (Fotos, Audios, Documentos, GIFs, Videos)
// ==========================================================================

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getMediaSourceURL(att) {
  if (att.local_path) {
    return `local-media://${encodeURIComponent(att.local_path)}`;
  }
  if (att.url) {
    return att.url;
  }
  return '';
}

// Índice de adjuntos renderizados (id -> adjunto) para resolver acciones desde los handlers inline.
const attachmentIndex = new Map();
// Firma del último render de adjuntos por mensaje, para no reconstruir el DOM (y cortar audio/video) sin cambios.
const attachmentSigByMessage = new Map();
// Adjuntos vigentes por mensaje (los mismos objetos que usa el render), para refrescar una tarjeta.
const attachmentsByMessage = new Map();

function attachmentsSignature(attachments) {
  return (attachments || []).map(a => `${a.id}|${a.download_status || ''}|${a.local_path || ''}`).join(';');
}

function attachmentTypeIcon(att) {
  const mime = (att.mime_type || '').toLowerCase();
  const name = (att.file_name || '').toLowerCase();
  if (mime.startsWith('image/')) return 'fa-solid fa-image';
  if (mime.startsWith('video/')) return 'fa-solid fa-film';
  if (mime.startsWith('audio/')) return 'fa-solid fa-microphone-lines';
  if (mime.includes('pdf') || name.endsWith('.pdf')) return 'fa-solid fa-file-pdf';
  if (mime.includes('zip') || mime.includes('rar') || mime.includes('tar') || mime.includes('compressed')) return 'fa-solid fa-file-zipper';
  return 'fa-solid fa-file';
}

function saveButtonHTML(att) {
  return `<button class="attachment-save-btn" title="Guardar como…" data-att-id="${escapeHTML(att.id || '')}" onclick="event.stopPropagation(); saveAttachmentFromUI(this.getAttribute('data-att-id'))"><i class="fa-solid fa-floppy-disk"></i> Guardar como…</button>`;
}

// Punto de entrada: elige la representación según el estado de descarga del adjunto.
// Fase 4: envoltorio para multimedia con spoiler o de una sola visualización.
function renderGuardedAttachmentHTML(att, opts) {
  const html = renderAttachmentHTML(att);
  const spoiler = !!(att && att.has_spoiler) || !!(opts && opts.msgSpoiler);
  const viewOnce = !!(att && att.view_once) || !!(opts && opts.msgViewOnce);
  if (!spoiler && !viewOnce) return html;
  const classes = ['media-guard', spoiler ? 'spoiler' : '', viewOnce ? 'view-once' : ''].filter(Boolean).join(' ');
  const label = viewOnce ? 'Ver una vez' : 'Contenido con spoiler — tocar para ver';
  return `<div class="${classes}" onclick="revealGuardedMedia(this)"><span class="media-guard-hint">${label}</span><div class="media-guard-body">${html}</div></div>`;
}

function revealGuardedMedia(guard) {
  if (!guard || !guard.classList) return;
  if (guard.classList.contains('view-once') && guard.classList.contains('revealed')) {
    guard.classList.add('consumed');
    return;
  }
  guard.classList.add('revealed');
}

function copySharedContactPhone(phone) {
  const text = String(phone || '').trim();
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try { navigator.clipboard.writeText(text); } catch (_) {}
  }
  showNotice('Número copiado', false);
  return true;
}

function renderAttachmentHTML(att) {
  if (!att) return '';
  if (att.id) attachmentIndex.set(att.id, att);
  const status = att.download_status || (att.local_path ? 'cached' : '');
  if (status !== 'remote_only' && status !== 'downloading' && status !== 'failed') {
    return `<div class="attachment-item">${renderCachedAttachmentHTML(att)}${saveButtonHTML(att)}</div>`;
  }
  const id = escapeHTML(att.id || '');
  const sizeStr = formatFileSize(att.file_size);
  let stateHTML;
  if (status === 'downloading') {
    stateHTML = `<div class="attachment-spinner" role="progressbar" aria-label="Descargando"><i class="fa-solid fa-circle-notch fa-spin"></i></div>`;
  } else if (status === 'failed') {
    stateHTML = `<button class="attachment-retry-btn" title="Reintentar descarga" data-att-id="${id}" onclick="event.stopPropagation(); downloadAttachmentFromCard(this.getAttribute('data-att-id'))"><i class="fa-solid fa-rotate-right"></i></button>`;
  } else {
    stateHTML = `<button class="attachment-download-btn" title="Descargar" data-att-id="${id}" onclick="event.stopPropagation(); downloadAttachmentFromCard(this.getAttribute('data-att-id'))"><i class="fa-solid fa-download"></i></button>`;
  }
  const meta = status === 'failed'
    ? `Falló la descarga${sizeStr ? ` • ${sizeStr}` : ''}`
    : (status === 'downloading' ? `Descargando…${sizeStr ? ` • ${sizeStr}` : ''}` : sizeStr);
  return `
    <div class="attachment-item">
      <div class="attachment-remote-card status-${status}">
        <div class="media-document-icon"><i class="${attachmentTypeIcon(att)}"></i></div>
        <div class="media-document-info">
          <div class="media-document-name">${escapeHTML(att.file_name || 'Archivo')}</div>
          <div class="media-document-meta">${escapeHTML(meta)}</div>
        </div>
        <div class="attachment-state">${stateHTML}</div>
      </div>
      ${saveButtonHTML(att)}
    </div>
  `;
}

// Reemplaza los adjuntos de la fila del mensaje (si cambió algo) con su representación actual.
function applyAttachmentsToRow(msgId, attachments) {
  if (!el.messagesContainer || !msgId || !attachments || attachments.length === 0) return;
  const sig = attachmentsSignature(attachments);
  if (attachmentSigByMessage.get(msgId) === sig) return;
  const row = el.messagesContainer.querySelector(`.message-row[data-msg-id="${msgId}"]`);
  if (!row) return;
  const container = row.querySelector('.msg-attachments');
  if (!container) return;
  container.innerHTML = attachments.map(a => renderAttachmentHTML(a)).join('');
  attachmentSigByMessage.set(msgId, sig);
  attachmentsByMessage.set(msgId, attachments);
}

function showNotice(text, isError) {
  const toast = document.createElement('div');
  toast.className = `notice-toast${isError ? ' error' : ''}`;
  toast.textContent = text;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

// Tocar para descargar / reintentar: muestra "descargando" de inmediato; el estado final llega por message_updated.
async function downloadAttachmentFromCard(attachmentId) {
  const att = attachmentIndex.get(attachmentId);
  if (!att) return;
  att.download_status = 'downloading';
  refreshMessageAttachments(att.message_id);
  try {
    await window.conduitAPI.downloadAttachment(attachmentId, false);
  } catch (err) {
    console.error('Error descargando adjunto:', err);
    att.download_status = 'failed';
    refreshMessageAttachments(att.message_id);
    showNotice('No se pudo iniciar la descarga', true);
  }
}

function refreshMessageAttachments(msgId) {
  applyAttachmentsToRow(msgId, attachmentsByMessage.get(msgId));
}

// Guardar como…: el diálogo y la copia viven en el proceso principal.
async function saveAttachmentFromUI(attachmentId) {
  const att = attachmentIndex.get(attachmentId);
  if (!att) return;
  try {
    const res = await window.conduitAPI.saveAttachmentAs(att);
    if (res && res.error) {
      showNotice(`No se pudo guardar: ${res.error}`, true);
    } else if (res && !res.canceled) {
      showNotice('Archivo guardado', false);
    }
  } catch (err) {
    console.error('Error guardando adjunto:', err);
    showNotice('No se pudo guardar el archivo', true);
  }
}

function renderCachedAttachmentHTML(att) {
  const src = getMediaSourceURL(att);
  const mime = (att.mime_type || '').toLowerCase();
  const name = att.file_name || 'Archivo';
  const sizeStr = formatFileSize(att.file_size);
  const safePath = escapeHTML(att.local_path || '');

  // 1. Fotos, GIFs y Stickers
  if (mime.startsWith('image/')) {
    const isGif = mime.includes('gif') || name.toLowerCase().endsWith('.gif') || !!att.is_animated;
    const isSticker = mime.includes('webp') || name.toLowerCase().startsWith('stk_');
    const wrapperClass = isSticker ? 'media-sticker-wrapper' : 'media-photo-wrapper';
    const starBtn = isSticker && att.local_path
      ? `<button type="button" class="sticker-star-btn" title="Guardar sticker en favoritos" data-sticker-path="${safePath}" data-sticker-name="${escapeHTML(name)}" data-sticker-mime="${escapeHTML(mime)}" data-sticker-animated="${att.is_animated ? 'true' : 'false'}" onclick="event.stopPropagation(); saveStickerFromAttachment(this)"><i class="fa-solid fa-star"></i></button>`
      : '';
    return `
      <div class="${wrapperClass}" data-media-src="${escapeHTML(src)}" data-media-type="image" data-media-name="${escapeHTML(name)}" data-media-path="${safePath}" data-media-att-id="${escapeHTML(att.id || '')}" onclick="openMediaLightbox(this.getAttribute('data-media-src'), this.getAttribute('data-media-type'), this.getAttribute('data-media-name'), this.getAttribute('data-media-path'), this.getAttribute('data-media-att-id'))">
        <img class="media-photo-img${isSticker ? ' media-sticker-img' : ''}" src="${escapeHTML(src)}" alt="${escapeHTML(name)}" loading="lazy" />
        ${isGif ? `<div class="media-photo-overlay"><i class="fa-solid fa-play"></i> GIF</div>` : ''}
        ${isSticker ? `<div class="media-photo-overlay"><i class="fa-solid fa-note-sticky"></i> Sticker</div>${starBtn}` : ''}
      </div>
    `;
  }
  // Sticker animado de Telegram (.tgs): sin reproducción nativa, tarjeta identificable.
  if (mime === 'application/x-tgsticker' || name.toLowerCase().endsWith('.tgs')) {
    const starBtn = att.local_path
      ? `<button type="button" class="sticker-star-btn" title="Guardar sticker en favoritos" data-sticker-path="${safePath}" data-sticker-name="${escapeHTML(name)}" data-sticker-mime="${escapeHTML(mime)}" data-sticker-animated="true" onclick="event.stopPropagation(); saveStickerFromAttachment(this)"><i class="fa-solid fa-star"></i></button>`
      : '';
    return `<div class="media-sticker-card"><i class="fa-solid fa-note-sticky"></i><span>${escapeHTML(name)}</span>${starBtn}</div>`;
  }

  // 2. Videos (GIF/video nota se reproducen solos, sin controles)
  if (mime.startsWith('video/')) {
    const playableSrc = resolvePlayableLocalMediaUrl(src);
    if (att.is_animated) {
      return `
        <div class="media-gif-wrapper">
          <video class="media-gif-video" autoplay loop muted playsinline preload="metadata" onerror="hydrateLocalVideoOnError(this)">
            <source src="${escapeHTML(playableSrc)}" type="${escapeHTML(mime)}" onerror="hydrateLocalVideoOnError(this.parentElement)">
          </video>
          <div class="media-photo-overlay"><i class="fa-solid fa-play"></i> GIF</div>
        </div>
      `;
    }
    const isRound = !!att.is_voice;
    return `
      <div class="media-video-wrapper${isRound ? ' video-note-round' : ''}">
        <button class="video-open-lightbox-btn" data-media-src="${escapeHTML(src)}" data-media-type="video" data-media-name="${escapeHTML(name)}" data-media-path="${safePath}" data-media-att-id="${escapeHTML(att.id || '')}" onclick="openMediaLightbox(this.getAttribute('data-media-src'), this.getAttribute('data-media-type'), this.getAttribute('data-media-name'), this.getAttribute('data-media-path'), this.getAttribute('data-media-att-id'))" title="Ver en ventana grande">
          <i class="fa-solid fa-expand"></i> Pantalla completa
        </button>
        <video class="media-video-el" controls preload="metadata" onerror="hydrateLocalVideoOnError(this)">
          <source src="${escapeHTML(playableSrc)}" type="${escapeHTML(mime)}" onerror="hydrateLocalVideoOnError(this.parentElement)">
          Tu sistema no soporta la reproducción directa de este video.
        </video>
      </div>
    `;
  }

  // 3. Audios y Notas de Voz
  if (mime.startsWith('audio/')) {
    return renderAudioPlayerHTML(att, src, mime, name);
  }

  // 4. Documentos (PDF, DOCX, ZIP, etc.)
  let docIcon = 'fa-solid fa-file';
  if (mime.includes('pdf') || name.toLowerCase().endsWith('.pdf')) {
    docIcon = 'fa-solid fa-file-pdf';
  } else if (mime.includes('zip') || mime.includes('rar') || mime.includes('tar') || mime.includes('compressed')) {
    docIcon = 'fa-solid fa-file-zipper';
  } else if (mime.includes('word') || mime.includes('officedocument') || name.toLowerCase().endsWith('.docx') || name.toLowerCase().endsWith('.doc')) {
    docIcon = 'fa-solid fa-file-word';
  } else if (mime.includes('excel') || mime.includes('sheet') || name.toLowerCase().endsWith('.xlsx') || name.toLowerCase().endsWith('.csv')) {
    docIcon = 'fa-solid fa-file-excel';
  } else if (mime.includes('text') || name.toLowerCase().endsWith('.txt')) {
    docIcon = 'fa-solid fa-file-lines';
  }

  return `
    <div class="media-document-card" data-media-path="${safePath}" onclick="openMediaDocument(this.getAttribute('data-media-path'))" title="Clic para abrir con la aplicación del sistema">
      <div class="media-document-icon"><i class="${docIcon}"></i></div>
      <div class="media-document-info">
        <div class="media-document-name">${escapeHTML(name)}</div>
        <div class="media-document-meta">${sizeStr ? `${sizeStr} • ` : ''}Clic para abrir</div>
      </div>
      <div class="media-document-action"><i class="fa-solid fa-arrow-up-right-from-square"></i></div>
    </div>
  `;
}

// Abrir documento con el visor de archivos nativo del SO (PDF, LibreOffice, etc.)
async function openMediaDocument(filePath) {
  if (!filePath) {
    alert('El archivo no está disponible localmente en el disco.');
    return;
  }
  try {
    const ok = await window.conduitAPI.openPath(filePath);
    if (!ok) {
      console.warn('No se pudo abrir automáticamente la ruta:', filePath);
    }
  } catch (err) {
    console.error('Error abriendo archivo del sistema:', err);
  }
}

// Variables activas del modal Lightbox, Carrusel y Zoom
let activeLightboxPath = '';
let activeLightboxAttachmentId = '';
let activeLightboxOriginalUrl = '';
let lightboxPlaylist = [];
let lightboxCurrentIndex = -1;
const LIGHTBOX_ZOOM_MIN = 1;
const LIGHTBOX_ZOOM_MAX = 5;
const LIGHTBOX_ZOOM_STEP = 0.25;
let lightboxZoom = 1;
let lightboxPanX = 0;
let lightboxPanY = 0;
let lightboxDragging = false;
let lightboxDragStartX = 0;
let lightboxDragStartY = 0;
let lightboxPanStartX = 0;
let lightboxPanStartY = 0;

// ==========================================
// Reenvío de Mensajes (S4, S5, S6)
// ==========================================
function openForwardModal(msg) {
  if (!msg) return;
  state.forwardTargetMessage = msg;

  if (el.forwardPreview) {
    let previewHTML = '';
    const sender = escapeHTML(msg.sender_name || (msg.sender_type === 'me' ? 'Tú' : 'Contacto'));
    previewHTML += `<div class="forward-preview-sender">${sender}</div>`;
    if (msg.body) {
      previewHTML += `<div class="forward-preview-body">${escapeHTML(msg.body)}</div>`;
    }
    if (msg.attachments && msg.attachments.length > 0) {
      previewHTML += `<div class="forward-preview-atts">` + msg.attachments.map(a => `
        <span class="forward-att-chip">
          <i class="fa-solid fa-paperclip"></i> ${escapeHTML(a.file_name || 'Archivo')}
        </span>
      `).join('') + `</div>`;
    }
    el.forwardPreview.innerHTML = previewHTML;
  }

  if (el.forwardSearchInput) {
    el.forwardSearchInput.value = '';
  }

  filterForwardConversations('');

  if (el.forwardModal) {
    el.forwardModal.classList.remove('hidden');
  }

  if (el.forwardSearchInput && typeof el.forwardSearchInput.focus === 'function') {
    el.forwardSearchInput.focus();
  }
}

function closeForwardModal() {
  state.forwardTargetMessage = null;
  if (el.forwardModal) {
    el.forwardModal.classList.add('hidden');
  }
  if (el.forwardSearchInput) {
    el.forwardSearchInput.value = '';
  }
}

function filterForwardConversations(query) {
  if (!el.forwardConvList) return;
  el.forwardConvList.innerHTML = '';
  const q = (query || '').trim().toLowerCase();

  const convs = (state.conversations || []).filter(c => {
    if (!q) return true;
    const title = (c.title || '').toLowerCase();
    const serverName = (c.server_name || '').toLowerCase();
    return title.includes(q) || serverName.includes(q);
  });

  if (convs.length === 0) {
    el.forwardConvList.innerHTML = `<div class="loading-state" style="padding:16px;">No se encontraron conversaciones</div>`;
    return;
  }

  convs.forEach(conv => {
    const item = document.createElement('div');
    item.className = 'forward-conv-item';
    item.dataset.convId = conv.id;
    item.onclick = () => forwardMessageToConversation(conv.id);

    const provInfo = providerInfoForConversation(conv);
    const provBadge = provInfo.badge;
    const provIcon = provInfo.icon;

    const fallbackIcon = conv.channel_type === 'voice' ? '🔊' : (conv.channel_type === 'text' ? '#' : '');
    const avatarContent = getAvatarHTML(conv.avatar_url, conv.title || 'Conversación', fallbackIcon);

    item.innerHTML = `
      <div class="conv-avatar">
        ${avatarContent}
        <div class="conv-badge-provider ${provBadge}"${providerBadgeStyleAttr(provInfo)}><i class="${provIcon}"></i></div>
      </div>
      <div class="conv-content">
        <div class="conv-header-row">
          <div class="conv-title">${escapeHTML(conv.title || 'Conversación')}</div>
        </div>
      </div>
    `;
    el.forwardConvList.appendChild(item);
  });
}

async function forwardMessageToConversation(targetConvId) {
  const msg = state.forwardTargetMessage;
  if (!msg || !targetConvId) return;

  // Reenvío nativo (conserva autor/metadatos en el proveedor) con fallback local.
  if (msg.id && window.conduitAPI && typeof window.conduitAPI.forwardMessage === 'function') {
    try {
      const res = await window.conduitAPI.forwardMessage([msg.id], targetConvId, false, false);
      if (res && res.success) {
        closeForwardModal();
        showNotice('Mensaje reenviado');
        selectConversation(targetConvId);
        return;
      }
    } catch (nativeErr) {
      console.warn('Reenvío nativo falló, se usa el reenvío local:', nativeErr);
    }
  }

  try {
    const outgoingAttachments = [];
    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        let filePath = att.local_path;
        if (!filePath && (att.download_status === 'remote_only' || !att.download_status)) {
          // Descargar a demanda con wait=true para resolver ruta local
          try {
            const res = await window.conduitAPI.downloadAttachment(att.id, true);
            filePath = (res && res.local_path) || att.local_path;
          } catch (e) {
            console.error('Error descargando adjunto para reenvío:', e);
          }
        }
        if (!filePath) {
          showNotice('No se pudo preparar el archivo adjunto para el reenvío', true);
          return;
        }
        outgoingAttachments.push({
          path: filePath,
          file_path: filePath,
          name: att.file_name || 'adjunto',
          file_name: att.file_name || 'adjunto',
          mime: att.mime_type || 'application/octet-stream',
          mime_type: att.mime_type || 'application/octet-stream',
          size: att.file_size || 0,
          file_size: att.file_size || 0,
        });
      }
    }

    await window.conduitAPI.sendMessage(
      targetConvId,
      msg.body || '',
      null,
      null,
      outgoingAttachments.length > 0 ? outgoingAttachments : null
    );

    closeForwardModal();
    showNotice('Mensaje reenviado');
    selectConversation(targetConvId);
  } catch (err) {
    console.error('Error reenviando mensaje:', err);
    alert('Error al reenviar mensaje: ' + (err.message || err));
  }
}

const linkPreviewCache = new Map();
const URL_MATCH_REGEX = /https?:\/\/[^\s<>"'`]+/gi;

function stripTrailingUrlPunctuation(rawUrl) {
  return String(rawUrl || '').replace(/[.,;!?)]+$/, '');
}

function extractFirstHttpUrl(text) {
  if (!text || typeof text !== 'string') return '';
  URL_MATCH_REGEX.lastIndex = 0;
  const match = URL_MATCH_REGEX.exec(text);
  if (!match) return '';
  return stripTrailingUrlPunctuation(match[0]);
}

function linkifyMessageBody(text) {
  if (!text || typeof text !== 'string') return '';
  URL_MATCH_REGEX.lastIndex = 0;
  let result = '';
  let lastIndex = 0;
  let match;
  while ((match = URL_MATCH_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      result += escapeHTML(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    const cleanUrl = stripTrailingUrlPunctuation(raw);
    const trailing = raw.slice(cleanUrl.length);
    const safeUrl = escapeHTML(cleanUrl);
    result += `<a href="${safeUrl}" class="msg-link" data-external-url="${safeUrl}">${safeUrl}</a>${escapeHTML(trailing)}`;
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < text.length) {
    result += escapeHTML(text.slice(lastIndex));
  }
  return result;
}

// Fase 4: barra de formato del compositor (envuelve la selección en Markdown).
const COMPOSER_FORMAT_MARKERS = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  underline: ['__', '__'],
  strike: ['~~', '~~'],
  code: ['`', '`'],
  pre: ['```\n', '\n```'],
  spoiler: ['||', '||'],
};

function applyComposerFormat(kind) {
  const input = el.messageInput || document.getElementById('message-input');
  if (!input) return '';
  const value = String(input.value || '');
  const start = typeof input.selectionStart === 'number' ? input.selectionStart : value.length;
  const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : value.length;
  const selected = value.slice(start, end);
  let next = value;
  if (kind === 'quote') {
    const before = value.slice(0, start);
    const lineStart = before.lastIndexOf('\n') + 1;
    const block = value.slice(lineStart, end || value.length);
    const quoted = (block || selected || '').split('\n').map(line => `> ${line}`).join('\n');
    next = value.slice(0, lineStart) + quoted + value.slice(end || value.length);
  } else {
    const markers = COMPOSER_FORMAT_MARKERS[kind];
    if (!markers) return value;
    next = value.slice(0, start) + markers[0] + selected + markers[1] + value.slice(end);
  }
  input.value = next;
  if (typeof input.focus === 'function') input.focus();
  const caret = next.length;
  try {
    if (typeof input.setSelectionRange === 'function') {
      const innerStart = kind === 'quote' ? 0 : start + COMPOSER_FORMAT_MARKERS[kind][0].length;
      input.setSelectionRange(innerStart, kind === 'quote' ? caret : innerStart + selected.length);
    }
  } catch (_) {}
  return next;
}

function wireComposerFormatBar() {
  const bar = document.getElementById('composer-format-bar');
  if (!bar || typeof bar.querySelectorAll !== 'function') return;
  bar.querySelectorAll('[data-format]').forEach(btn => {
    btn.addEventListener('click', (evt) => {
      if (evt && typeof evt.preventDefault === 'function') evt.preventDefault();
      applyComposerFormat(btn.dataset.format);
      if (el.messageInput && typeof el.messageInput.dispatchEvent === 'function') {
        el.messageInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  });
}

// Fase 4/T7: envío de ubicación y contacto compartido.
async function sendLocationMessage(latitude, longitude, title, address) {
  const convId = state.activeConversationId;
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!convId || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (!window.conduitAPI || typeof window.conduitAPI.sendLocation !== 'function') return null;
  const res = await window.conduitAPI.sendLocation(convId, lat, lon, title || '', address || '');
  if (res && typeof res === 'object' && res.id) {
    const cache = state.messageCache.get(convId);
    if (cache && Array.isArray(cache.messages)) cache.messages.push(res);
    appendMessageBubble(res);
  }
  return res;
}

async function sendSharedContactMessage(contact) {
  const convId = state.activeConversationId;
  if (!convId || !contact || !String(contact.display_name || '').trim()) return null;
  if (!window.conduitAPI || typeof window.conduitAPI.sendSharedContact !== 'function') return null;
  const res = await window.conduitAPI.sendSharedContact(convId, contact.display_name || '', contact.phone_number || '', contact.vcard || '');
  if (res && typeof res === 'object' && res.id) {
    const cache = state.messageCache.get(convId);
    if (cache && Array.isArray(cache.messages)) cache.messages.push(res);
    appendMessageBubble(res);
  }
  return res;
}

// Botones del compositor para compartir ubicación actual o el contacto del chat 1:1.
function shareCurrentLocation() {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    showNotice('Geolocalización no disponible', true);
    return;
  }
  navigator.geolocation.getCurrentPosition((position) => {
    sendLocationMessage(position.coords.latitude, position.coords.longitude, 'Mi ubicación', '');
  }, () => showNotice('No se pudo obtener la ubicación', true));
}

function shareActiveContact() {
  const conv = findConversationById(state.activeConversationId);
  if (!conv) return;
  const contact = (state.contacts || []).find(c => c.id === conv.contact_id)
    || (state.contacts || []).find(c => c.display_name === conv.title);
  if (!contact) {
    showNotice('No hay un contacto guardado para compartir', true);
    return;
  }
  sendSharedContactMessage({
    display_name: contact.display_name,
    phone_number: contact.phone || (contact.channels && contact.channels[0] && contact.channels[0].remote_id) || '',
    vcard: '',
  });
}

function openExternalLink(event, url) {
  if (event) event.preventDefault();
  if (url && window.conduitAPI && typeof window.conduitAPI.openExternal === 'function') {
    window.conduitAPI.openExternal(url);
  }
}

function renderLinkPreviewCardHTML(preview) {
  if (!preview || !preview.url) return '';
  const safeUrl = escapeHTML(preview.url);
  const safeTitle = escapeHTML(preview.title || preview.domain || preview.url);
  const safeDesc = escapeHTML(preview.description || '');
  const safeSite = escapeHTML(preview.siteName || preview.domain || '');
  const imgHTML = preview.image && /^https?:\/\//i.test(preview.image)
    ? `<div class="link-preview-thumb"><img src="${escapeHTML(preview.image)}" alt="" loading="lazy" onerror="this.parentElement.style.display='none'" /></div>`
    : '';
  return `
    <div class="link-preview-card" data-external-url="${safeUrl}" title="${safeUrl}">
      ${imgHTML}
      <div class="link-preview-body">
        <div class="link-preview-domain">${safeSite}</div>
        <div class="link-preview-title">${safeTitle}</div>
        ${safeDesc ? `<div class="link-preview-desc">${safeDesc}</div>` : ''}
      </div>
    </div>
  `;
}

async function loadLinkPreviewIntoRow(row, url) {
  if (!row || !url || !window.conduitAPI || typeof window.conduitAPI.fetchLinkPreview !== 'function') return;
  try {
    const preview = await window.conduitAPI.fetchLinkPreview(url);
    linkPreviewCache.set(url, preview || null);
    if (!preview) return;
    const cardHTML = renderLinkPreviewCardHTML(preview);
    const slot = row.querySelector && row.querySelector('.link-preview-slot');
    if (slot && slot.parentNode) {
      slot.outerHTML = cardHTML;
    } else if (typeof row._html === 'string') {
      const marker = `<div class="link-preview-slot" data-preview-url="${escapeHTML(url)}"></div>`;
      row._html = row._html.replace(marker, cardHTML);
    }
  } catch {
    linkPreviewCache.set(url, null);
  }
}

function formatAudioDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function formatDurationSeconds(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

const AUDIO_WAVEFORM_MAX_BARS = 32;

function downsampleWaveform(waveform, maxBars = AUDIO_WAVEFORM_MAX_BARS) {
  if (!Array.isArray(waveform) || waveform.length === 0) return [];
  if (waveform.length <= maxBars) return waveform;
  const out = [];
  const step = waveform.length / maxBars;
  for (let i = 0; i < maxBars; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(waveform.length, Math.max(start + 1, Math.floor((i + 1) * step)));
    let peak = 0;
    for (let j = start; j < end; j++) {
      const v = Math.max(0, Math.min(100, Number(waveform[j]) || 0));
      if (v > peak) peak = v;
    }
    out.push(peak);
  }
  return out;
}

function buildAudioWaveformBarsHTML(seedKey, waveform) {
  // Si el proveedor mandó la forma de onda real (0..100), se dibuja esa
  // (re-muestreada a AUDIO_WAVEFORM_MAX_BARS para no desbordar la tarjeta).
  if (Array.isArray(waveform) && waveform.length > 0) {
    return downsampleWaveform(waveform).map(value => {
      const level = Math.max(0, Math.min(100, Number(value) || 0));
      const heightPct = 10 + Math.round((level / 100) * 90);
      return `<span class="audio-wave-bar" style="height:${heightPct}%"></span>`;
    }).join('');
  }
  let hash = 2166136261;
  const str = String(seedKey || 'audio');
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars = [];
  for (let i = 0; i < 24; i++) {
    const val = Math.abs(Math.imul(hash ^ (i * 37), 2654435761)) % 100;
    const heightPct = 25 + Math.round((val / 100) * 75);
    bars.push(`<span class="audio-wave-bar" style="height:${heightPct}%"></span>`);
  }
  return bars.join('');
}

function normalizeAudioMime(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/x-flac') return 'audio/flac';
  return base;
}

function resolvePlayableLocalMediaUrl(rawSrc) {
  if (!rawSrc || typeof rawSrc !== 'string' || !/^local-media:\/\//i.test(rawSrc)) {
    return rawSrc;
  }
  const base = typeof window !== 'undefined' && typeof window.__CONDUIT_MEDIA_BASE_URL__ === 'string'
    ? window.__CONDUIT_MEDIA_BASE_URL__
    : '';
  if (!base) return rawSrc;
  const normalized = normalizeLocalMediaFetchUrl(rawSrc);
  const pathPart = normalized.replace(/^local-media:\/\/localhost/i, '');
  if (!pathPart.startsWith('/')) return rawSrc;
  return `${base}/media${pathPart}`;
}

function resolveEmbedUrl(embedUrl) {
  if (!embedUrl || typeof embedUrl !== 'string') return embedUrl;
  const ytMatch = embedUrl.match(/^https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\/([a-zA-Z0-9_-]{11})(?:\?|$)/i);
  if (!ytMatch) return embedUrl;
  const base = typeof window !== 'undefined' && typeof window.__CONDUIT_MEDIA_BASE_URL__ === 'string'
    ? window.__CONDUIT_MEDIA_BASE_URL__
    : '';
  if (!base) return embedUrl;
  return `${base}/embed/youtube/${ytMatch[1]}`;
}

function renderAudioPlayerHTML(att, src, mime, name) {
  const seed = (att && att.id) || name || src;
  const barsHTML = buildAudioWaveformBarsHTML(seed, att && att.waveform);
  const durationLabel = att && Number(att.duration_seconds) > 0 ? formatDurationSeconds(att.duration_seconds) : '0:00';
  const voiceClass = att && att.is_voice ? ' is-voice' : '';
  const sourceMime = normalizeAudioMime(mime);
  const playableSrc = resolvePlayableLocalMediaUrl(src);
  const sourceTag = sourceMime
    ? `<source src="${escapeHTML(playableSrc)}" type="${escapeHTML(sourceMime)}">`
    : `<source src="${escapeHTML(playableSrc)}">`;
  return `
    <div class="media-audio-card${voiceClass}" data-audio-seed="${escapeHTML(seed)}" data-duration="${Number(att && att.duration_seconds) || 0}">
      <audio class="audio-native-el" preload="metadata"
        onloadedmetadata="initAudioPlayerMeta(this)"
        ontimeupdate="syncAudioPlayerProgress(this)"
        onended="resetAudioPlayerUI(this)">
        ${sourceTag}
      </audio>
      <button type="button" class="audio-play-btn" onclick="toggleAudioPlay(this)" title="Reproducir / Pausar">
        <i class="fa-solid fa-play"></i>
      </button>
      <div class="audio-player-main">
        <div class="audio-waveform-track" onclick="seekAudioTrack(event, this)" title="Saltar en el audio">
          ${barsHTML}
        </div>
        <div class="audio-player-meta">
          <span class="audio-time-label">${durationLabel}</span>
          <span class="audio-file-label" title="${escapeHTML(name)}"><i class="fa-solid ${att && att.is_voice ? 'fa-microphone' : 'fa-microphone-lines'}"></i> ${escapeHTML(att && att.is_voice ? 'Nota de voz' : (name || 'Audio'))}</span>
        </div>
      </div>
      <button type="button" class="audio-speed-btn" onclick="cycleAudioSpeed(this)" title="Velocidad de reproducción">1x</button>
    </div>
  `;
}

const LOCAL_MEDIA_BLOB_CACHE_MAX = 64;
const localMediaBlobCache = new Map();

function normalizeLocalMediaFetchUrl(rawSrc) {
  if (!rawSrc || typeof rawSrc !== 'string') return '';
  if (/^local-media:\/\/localhost\//i.test(rawSrc)) return rawSrc;
  const rest = rawSrc.slice('local-media://'.length);
  try {
    const decoded = decodeURIComponent(rest);
    const encoded = decoded
      .split('/')
      .map(seg => encodeURIComponent(seg).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase()))
      .join('/');
    return `local-media://localhost${encoded.startsWith('/') ? encoded : `/${encoded}`}`;
  } catch (_) {
    return rawSrc;
  }
}

async function resolveLocalMediaBlobUrl(rawSrc, fallbackMime) {
  if (!rawSrc || !/^local-media:\/\//i.test(rawSrc)) return rawSrc;
  if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return rawSrc;
  }
  const cacheKey = normalizeLocalMediaFetchUrl(rawSrc);
  if (localMediaBlobCache.has(cacheKey)) {
    const cached = localMediaBlobCache.get(cacheKey);
    localMediaBlobCache.delete(cacheKey);
    localMediaBlobCache.set(cacheKey, cached);
    return cached;
  }
  const res = await fetch(cacheKey);
  if (!res || !res.ok) {
    throw new Error(`HTTP ${res ? res.status : 'failed'}`);
  }
  let blob = await res.blob();
  const cleanFallbackMime = normalizeAudioMime(fallbackMime);
  if ((!blob.type || blob.type === 'application/octet-stream') && cleanFallbackMime && typeof Blob === 'function') {
    blob = new Blob([blob], { type: cleanFallbackMime });
  }
  const blobUrl = URL.createObjectURL(blob);
  localMediaBlobCache.set(cacheKey, blobUrl);
  while (localMediaBlobCache.size > LOCAL_MEDIA_BLOB_CACHE_MAX) {
    const oldestKey = localMediaBlobCache.keys().next().value;
    const oldestUrl = localMediaBlobCache.get(oldestKey);
    localMediaBlobCache.delete(oldestKey);
    if (typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(oldestUrl); } catch (_) {}
    }
  }
  return blobUrl;
}

async function ensureMediaElementPlayable(mediaEl) {
  if (!mediaEl || typeof mediaEl.getAttribute !== 'function') return;
  const directSrc = mediaEl.getAttribute('src') || '';
  const sourceEl = typeof mediaEl.querySelector === 'function' ? mediaEl.querySelector('source') : null;
  const sourceSrc = sourceEl && typeof sourceEl.getAttribute === 'function' ? (sourceEl.getAttribute('src') || '') : '';
  const sourceType = sourceEl && typeof sourceEl.getAttribute === 'function' ? (sourceEl.getAttribute('type') || '') : '';
  const src = directSrc || sourceSrc;
  if (!src || !/^local-media:\/\//i.test(src)) return;
  if (mediaEl.dataset && mediaEl.dataset.blobHydrated === src) return;

  const loopbackUrl = resolvePlayableLocalMediaUrl(src);
  const targetUrl = loopbackUrl !== src
    ? loopbackUrl
    : await resolveLocalMediaBlobUrl(src, sourceType);
  if (targetUrl && targetUrl !== src) {
    if (sourceEl) {
      mediaEl.innerHTML = '';
    }
    mediaEl.src = targetUrl;
    if (mediaEl.dataset) {
      mediaEl.dataset.blobHydrated = src;
    }
    if (typeof mediaEl.load === 'function') {
      mediaEl.load();
    }
  }
}

async function hydrateLocalVideoOnError(video) {
  if (!video || (video.dataset && video.dataset.blobTried === '1')) return;
  if (video.dataset) video.dataset.blobTried = '1';
  try {
    await ensureMediaElementPlayable(video);
    if (video.autoplay && typeof video.play === 'function') {
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (err) {
    console.error('Error hidratando video local:', err);
  }
}

async function toggleAudioPlay(btn) {
  const card = btn && btn.closest('.media-audio-card');
  if (!card) return;
  const audio = card.querySelector('.audio-native-el');
  if (!audio) return;

  if (audio.paused) {
    document.querySelectorAll('.audio-native-el').forEach(other => {
      if (other !== audio && !other.paused) {
        other.pause();
        const otherBtn = other.closest('.media-audio-card')?.querySelector('.audio-play-btn i');
        if (otherBtn) otherBtn.className = 'fa-solid fa-play';
      }
    });
    const icon = btn.querySelector('i');
    try {
      await ensureMediaElementPlayable(audio);
    } catch (err) {
      if (icon) icon.className = 'fa-solid fa-play';
      console.error('Error preparando audio local:', err);
      if (typeof showNotice === 'function') {
        showNotice('No se pudo reproducir el audio', true);
      }
      return;
    }
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.then(() => {
        if (icon) icon.className = 'fa-solid fa-pause';
      }).catch((err) => {
        if (icon) icon.className = 'fa-solid fa-play';
        console.error('Error reproduciendo audio:', err);
        if (typeof showNotice === 'function') {
          showNotice('No se pudo reproducir el audio', true);
        }
      });
    } else if (icon) {
      icon.className = 'fa-solid fa-pause';
    }
  } else {
    audio.pause();
    const icon = btn.querySelector('i');
    if (icon) icon.className = 'fa-solid fa-play';
  }
}

function cycleAudioSpeed(btn) {
  const card = btn && btn.closest('.media-audio-card');
  if (!card) return;
  const audio = card.querySelector('.audio-native-el');
  const rates = [1, 1.5, 2];
  const current = audio ? audio.playbackRate : 1;
  const nextIdx = (rates.indexOf(current) + 1) % rates.length;
  const nextRate = rates[nextIdx];
  if (audio) audio.playbackRate = nextRate;
  btn.textContent = `${nextRate}x`;
}

function seekAudioTrack(event, track) {
  const card = track && track.closest('.media-audio-card');
  if (!card) return;
  const audio = card.querySelector('.audio-native-el');
  if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  const rect = track.getBoundingClientRect();
  if (!rect || rect.width <= 0) return;
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  audio.currentTime = ratio * audio.duration;
  syncAudioPlayerProgress(audio);
}

function initAudioPlayerMeta(audio) {
  const card = audio && audio.closest('.media-audio-card');
  if (!card) return;
  const label = card.querySelector('.audio-time-label');
  if (label && Number.isFinite(audio.duration)) {
    label.textContent = formatAudioDuration(audio.duration);
  }
}

function syncAudioPlayerProgress(audio) {
  const card = audio && audio.closest('.media-audio-card');
  if (!card) return;
  const label = card.querySelector('.audio-time-label');
  const bars = card.querySelectorAll('.audio-wave-bar');
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  const ratio = duration > 0 ? Math.min(1, audio.currentTime / duration) : 0;
  if (label) {
    label.textContent = duration > 0
      ? `${formatAudioDuration(audio.currentTime)} / ${formatAudioDuration(duration)}`
      : formatAudioDuration(audio.currentTime);
  }
  if (bars && bars.length) {
    const activeCount = Math.round(ratio * bars.length);
    bars.forEach((bar, idx) => {
      if (idx < activeCount) bar.classList.add('played');
      else bar.classList.remove('played');
    });
  }
}

function resetAudioPlayerUI(audio) {
  const card = audio && audio.closest('.media-audio-card');
  if (!card) return;
  const icon = card.querySelector('.audio-play-btn i');
  if (icon) icon.className = 'fa-solid fa-play';
  card.querySelectorAll('.audio-wave-bar').forEach(b => b.classList.remove('played'));
  initAudioPlayerMeta(audio);
}

// Detección y extracción de videos sociales (YouTube, TikTok, Instagram)
function parseSocialVideoLink(text) {
  if (!text || typeof text !== 'string') return null;

  // 1. YouTube (watch?v=, youtu.be/, shorts/, live/, embed/, m./music.)
  const ytMatch = text.match(/(?:https?:\/\/)?(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
  if (ytMatch) {
    const videoId = ytMatch[1];
    return {
      provider: 'youtube',
      badgeClass: 'youtube',
      badgeText: 'YouTube',
      iconClass: 'fa-brands fa-youtube',
      id: videoId,
      url: ytMatch[0].startsWith('http') ? ytMatch[0] : `https://${ytMatch[0]}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1`,
      thumbnailUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      title: 'Video de YouTube'
    };
  }

  // 2. TikTok (@user/video/1234567890)
  const ttMatch = text.match(/(?:https?:\/\/)?(?:www\.)?tiktok\.com\/@[^\/\s]+\/video\/(\d+)/i);
  if (ttMatch) {
    const videoId = ttMatch[1];
    return {
      provider: 'tiktok',
      badgeClass: 'tiktok',
      badgeText: 'TikTok',
      iconClass: 'fa-brands fa-tiktok',
      id: videoId,
      url: ttMatch[0].startsWith('http') ? ttMatch[0] : `https://${ttMatch[0]}`,
      embedUrl: `https://www.tiktok.com/embed/v2/${videoId}`,
      thumbnailUrl: '',
      title: 'Video de TikTok'
    };
  }

  // 3. Instagram Reels / Posts (/reel/xxx o /p/xxx)
  const igMatch = text.match(/(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|p|tv)\/([a-zA-Z0-9_-]+)/i);
  if (igMatch) {
    const mediaId = igMatch[1];
    return {
      provider: 'instagram',
      badgeClass: 'instagram',
      badgeText: 'Instagram',
      iconClass: 'fa-brands fa-instagram',
      id: mediaId,
      url: igMatch[0].startsWith('http') ? igMatch[0] : `https://${igMatch[0]}`,
      embedUrl: `https://www.instagram.com/p/${mediaId}/embed/captioned/`,
      thumbnailUrl: '',
      title: 'Video de Instagram'
    };
  }

  return null;
}

function renderSocialVideoCardHTML(social) {
  if (!social) return '';
  const thumb = social.thumbnailUrl 
    ? `<img src="${escapeHTML(social.thumbnailUrl)}" alt="${escapeHTML(social.title)}" loading="lazy" />` 
    : `<i class="${escapeHTML(social.iconClass)}" style="font-size:48px;opacity:0.85;"></i>`;

  return `
    <div class="social-video-card" data-embed-url="${escapeHTML(social.embedUrl)}" data-social-title="${escapeHTML(social.title)}" data-source-url="${escapeHTML(social.url)}" onclick="openSocialVideoLightbox(this.getAttribute('data-embed-url'), this.getAttribute('data-social-title'), this.getAttribute('data-source-url'))">
      <div class="social-video-preview">
        ${thumb}
        <div class="social-video-play-overlay">
          <i class="fa-solid fa-play"></i>
        </div>
      </div>
      <div class="social-video-info">
        <span class="social-video-badge ${escapeHTML(social.badgeClass)}">
          <i class="${escapeHTML(social.iconClass)}"></i> ${escapeHTML(social.badgeText)}
        </span>
        <span class="social-video-link" title="${escapeHTML(social.url)}">${escapeHTML(social.url)}</span>
      </div>
    </div>
  `;
}

// Genera la lista ordenada de elementos multimedia de la conversación activa para el carrusel
function buildConversationMediaPlaylist() {
  const items = [];
  if (!state.activeConversationId || !state.messageCache || !state.messageCache.has(state.activeConversationId)) {
    return items;
  }

  const cached = state.messageCache.get(state.activeConversationId);
  if (!cached || !cached.messages) return items;

  // Orden cronológico
  const sorted = [...cached.messages].sort((a, b) => (Number(a.sent_at_unix) || 0) - (Number(b.sent_at_unix) || 0));

  sorted.forEach(msg => {
    // 1. Adjuntos locales de imagen y video
    if (Array.isArray(msg.attachments)) {
      msg.attachments.forEach(att => {
        const mime = (att.mime_type || '').toLowerCase();
        const isImg = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(att.file_name || att.local_path || '');
        const isVid = mime.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi)$/i.test(att.file_name || att.local_path || '');

        if (isImg || isVid) {
          const src = getMediaSourceURL(att);
          const name = att.file_name || (isVid ? 'Video' : 'Foto');
          items.push({
            type: isVid ? 'video' : 'image',
            src: src,
            name: name,
            localPath: att.local_path || '',
            attachmentId: att.id || '',
            messageId: msg.id || ''
          });
        }
      });
    }

    // 2. Videos sociales (YouTube, TikTok, Instagram) en el cuerpo del mensaje
    if (msg.body && !msg.poll && !msg.location && !msg.shared_contact) {
      const social = parseSocialVideoLink(msg.body);
      if (social) {
        items.push({
          type: 'embed',
          src: social.embedUrl,
          name: `${social.badgeText}: ${social.title}`,
          localPath: '',
          attachmentId: '',
          embedUrl: social.embedUrl,
          originalUrl: social.url,
          messageId: msg.id || ''
        });
      }
    }
  });

  return items;
}

function applyLightboxImageTransform() {
  const content = document.getElementById('lightbox-content');
  const label = document.getElementById('lightbox-btn-zoom-reset');
  const btnIn = document.getElementById('lightbox-btn-zoom-in');
  const btnOut = document.getElementById('lightbox-btn-zoom-out');
  if (label) label.textContent = `${Math.round(lightboxZoom * 100)}%`;
  if (btnIn) btnIn.disabled = lightboxZoom >= LIGHTBOX_ZOOM_MAX;
  if (btnOut) btnOut.disabled = lightboxZoom <= LIGHTBOX_ZOOM_MIN;
  const img = content && typeof content.querySelector === 'function' ? content.querySelector('img') : null;
  if (img) {
    if (img.style) {
      img.style.transform = `translate(${lightboxPanX}px, ${lightboxPanY}px) scale(${lightboxZoom})`;
    }
    if (img.classList) {
      img.classList.toggle('is-zoomed', lightboxZoom > LIGHTBOX_ZOOM_MIN);
      img.classList.toggle('is-dragging', lightboxDragging);
    }
  }
}

function setLightboxZoom(nextScale) {
  const raw = Number(nextScale);
  const clamped = Number.isFinite(raw)
    ? Math.max(LIGHTBOX_ZOOM_MIN, Math.min(LIGHTBOX_ZOOM_MAX, raw))
    : LIGHTBOX_ZOOM_MIN;
  lightboxZoom = Math.round(clamped * 100) / 100;
  if (lightboxZoom <= LIGHTBOX_ZOOM_MIN) {
    lightboxPanX = 0;
    lightboxPanY = 0;
  }
  applyLightboxImageTransform();
  return lightboxZoom;
}

function lightboxZoomIn() {
  return setLightboxZoom(lightboxZoom + LIGHTBOX_ZOOM_STEP);
}

function lightboxZoomOut() {
  return setLightboxZoom(lightboxZoom - LIGHTBOX_ZOOM_STEP);
}

function resetLightboxZoom() {
  lightboxPanX = 0;
  lightboxPanY = 0;
  lightboxDragging = false;
  return setLightboxZoom(LIGHTBOX_ZOOM_MIN);
}

function renderLightboxCurrentItem() {
  const modal = document.getElementById('media-lightbox-modal');
  const content = document.getElementById('lightbox-content');
  const title = document.getElementById('lightbox-filename');
  const counter = document.getElementById('lightbox-counter');
  const btnPrev = document.getElementById('lightbox-btn-prev');
  const btnNext = document.getElementById('lightbox-btn-next');
  const btnSaveAs = document.getElementById('lightbox-btn-save-as');
  const btnOpenSys = document.getElementById('lightbox-btn-open-system');
  const zoomControls = document.getElementById('lightbox-zoom-controls');

  if (!modal || !content || lightboxCurrentIndex < 0 || lightboxCurrentIndex >= lightboxPlaylist.length) return;

  const item = lightboxPlaylist[lightboxCurrentIndex];
  activeLightboxPath = item.localPath || '';
  activeLightboxAttachmentId = item.attachmentId || '';
  activeLightboxOriginalUrl = item.originalUrl || '';

  lightboxZoom = LIGHTBOX_ZOOM_MIN;
  lightboxPanX = 0;
  lightboxPanY = 0;
  lightboxDragging = false;

  if (title) title.textContent = item.name || 'Visualizador Multimedia';

  if (zoomControls) {
    zoomControls.classList.toggle('hidden', item.type !== 'image');
  }
  if (content.classList) {
    content.classList.toggle('is-image', item.type === 'image');
  }

  if (counter) {
    if (lightboxPlaylist.length > 1) {
      counter.textContent = `${lightboxCurrentIndex + 1} de ${lightboxPlaylist.length}`;
      counter.classList.remove('hidden');
    } else {
      counter.textContent = '';
      counter.classList.add('hidden');
    }
  }

  // Controles de navegación anterior / siguiente
  if (btnPrev && btnNext) {
    if (lightboxPlaylist.length > 1) {
      btnPrev.classList.remove('hidden');
      btnNext.classList.remove('hidden');
    } else {
      btnPrev.classList.add('hidden');
      btnNext.classList.add('hidden');
    }
  }

  // Botón guardar como
  if (btnSaveAs) {
    if (item.attachmentId) {
      btnSaveAs.classList.remove('hidden');
    } else {
      btnSaveAs.classList.add('hidden');
    }
  }

  // Botón abrir en sistema / abrir en navegador
  if (btnOpenSys) {
    if (item.localPath) {
      btnOpenSys.classList.remove('hidden');
      btnOpenSys.title = 'Abrir con visor predeterminado del sistema';
    } else if (item.originalUrl) {
      btnOpenSys.classList.remove('hidden');
      btnOpenSys.title = 'Abrir enlace en el navegador externo';
    } else {
      btnOpenSys.classList.add('hidden');
    }
  }

  // Render según tipo
  if (item.type === 'image') {
    content.innerHTML = `<img class="lightbox-zoom-img" src="${escapeHTML(item.src)}" alt="${escapeHTML(item.name)}" draggable="false" />`;
    applyLightboxImageTransform();
  } else if (item.type === 'video') {
    const playableVideoSrc = resolvePlayableLocalMediaUrl(item.src);
    content.innerHTML = `<video src="${escapeHTML(playableVideoSrc)}" controls autoplay onerror="hydrateLocalVideoOnError(this)" style="max-width:100%;max-height:80vh;border-radius:6px;outline:none;"></video>`;
  } else if (item.type === 'embed') {
    const finalEmbedUrl = resolveEmbedUrl(item.embedUrl);
    content.innerHTML = `<iframe src="${escapeHTML(finalEmbedUrl)}" referrerpolicy="strict-origin-when-cross-origin" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
  }

  modal.classList.remove('hidden');
}

function lightboxNext() {
  if (lightboxPlaylist.length <= 1) return;
  lightboxCurrentIndex = (lightboxCurrentIndex + 1) % lightboxPlaylist.length;
  renderLightboxCurrentItem();
}

function lightboxPrev() {
  if (lightboxPlaylist.length <= 1) return;
  lightboxCurrentIndex = (lightboxCurrentIndex - 1 + lightboxPlaylist.length) % lightboxPlaylist.length;
  renderLightboxCurrentItem();
}

function openMediaLightbox(mediaSrc, mediaType, fileName, localPath, attachmentId) {
  lightboxPlaylist = buildConversationMediaPlaylist();

  // Buscar el elemento en la playlist
  let matchIndex = lightboxPlaylist.findIndex(item => 
    (attachmentId && item.attachmentId === attachmentId) ||
    (localPath && item.localPath === localPath) ||
    (mediaSrc && item.src === mediaSrc)
  );

  if (matchIndex < 0) {
    const singleItem = {
      type: mediaType || 'image',
      src: mediaSrc,
      name: fileName || 'Archivo Multimedia',
      localPath: localPath || '',
      attachmentId: attachmentId || ''
    };
    lightboxPlaylist.push(singleItem);
    matchIndex = lightboxPlaylist.length - 1;
  }

  lightboxCurrentIndex = matchIndex;
  renderLightboxCurrentItem();
}

function openSocialVideoLightbox(embedUrl, title, originalUrl) {
  lightboxPlaylist = buildConversationMediaPlaylist();

  let matchIndex = lightboxPlaylist.findIndex(item => 
    (embedUrl && item.embedUrl === embedUrl) ||
    (originalUrl && item.originalUrl === originalUrl)
  );

  if (matchIndex < 0) {
    const singleItem = {
      type: 'embed',
      src: embedUrl,
      name: title || 'Video',
      localPath: '',
      attachmentId: '',
      embedUrl: embedUrl,
      originalUrl: originalUrl || ''
    };
    lightboxPlaylist.push(singleItem);
    matchIndex = lightboxPlaylist.length - 1;
  }

  lightboxCurrentIndex = matchIndex;
  renderLightboxCurrentItem();
}

function closeMediaLightbox() {
  const modal = document.getElementById('media-lightbox-modal');
  const content = document.getElementById('lightbox-content');
  const zoomControls = document.getElementById('lightbox-zoom-controls');
  if (!modal) return;
  modal.classList.add('hidden');
  if (content) {
    content.innerHTML = '';
    if (content.classList) content.classList.remove('is-image');
  }
  if (zoomControls) zoomControls.classList.add('hidden');
  activeLightboxPath = '';
  activeLightboxAttachmentId = '';
  activeLightboxOriginalUrl = '';
  lightboxCurrentIndex = -1;
  lightboxPlaylist = [];
  lightboxZoom = LIGHTBOX_ZOOM_MIN;
  lightboxPanX = 0;
  lightboxPanY = 0;
  lightboxDragging = false;
}

// Configurar eventos del modal Lightbox y Carrusel
document.addEventListener('DOMContentLoaded', () => {
  const modal = document.getElementById('media-lightbox-modal');
  const btnClose = document.getElementById('lightbox-btn-close');
  const btnOpenSys = document.getElementById('lightbox-btn-open-system');
  const btnPrev = document.getElementById('lightbox-btn-prev');
  const btnNext = document.getElementById('lightbox-btn-next');

  if (btnClose) {
    btnClose.addEventListener('click', closeMediaLightbox);
  }

  if (btnPrev) {
    btnPrev.addEventListener('click', (e) => {
      e.stopPropagation();
      lightboxPrev();
    });
  }

  if (btnNext) {
    btnNext.addEventListener('click', (e) => {
      e.stopPropagation();
      lightboxNext();
    });
  }

  if (btnOpenSys) {
    btnOpenSys.addEventListener('click', () => {
      if (activeLightboxPath) {
        openMediaDocument(activeLightboxPath);
      } else if (activeLightboxOriginalUrl && window.conduitAPI && typeof window.conduitAPI.openExternal === 'function') {
        window.conduitAPI.openExternal(activeLightboxOriginalUrl);
      }
    });
  }

  const btnSaveAs = document.getElementById('lightbox-btn-save-as');
  if (btnSaveAs) {
    btnSaveAs.addEventListener('click', () => {
      if (activeLightboxAttachmentId) saveAttachmentFromUI(activeLightboxAttachmentId);
    });
  }

  const btnZoomIn = document.getElementById('lightbox-btn-zoom-in');
  const btnZoomOut = document.getElementById('lightbox-btn-zoom-out');
  const btnZoomReset = document.getElementById('lightbox-btn-zoom-reset');
  const lightboxContent = document.getElementById('lightbox-content');
  if (btnZoomIn) {
    btnZoomIn.addEventListener('click', (e) => {
      e.stopPropagation();
      lightboxZoomIn();
    });
  }
  if (btnZoomOut) {
    btnZoomOut.addEventListener('click', (e) => {
      e.stopPropagation();
      lightboxZoomOut();
    });
  }
  if (btnZoomReset) {
    btnZoomReset.addEventListener('click', (e) => {
      e.stopPropagation();
      resetLightboxZoom();
    });
  }
  if (lightboxContent) {
    lightboxContent.addEventListener('wheel', (e) => {
      const currentItem = lightboxPlaylist[lightboxCurrentIndex];
      if (!modal || modal.classList.contains('hidden') || !currentItem || currentItem.type !== 'image') return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (e.deltaY < 0) lightboxZoomIn();
      else if (e.deltaY > 0) lightboxZoomOut();
    }, { passive: false });
    lightboxContent.addEventListener('dblclick', (e) => {
      const currentItem = lightboxPlaylist[lightboxCurrentIndex];
      if (!modal || modal.classList.contains('hidden') || !currentItem || currentItem.type !== 'image') return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      setLightboxZoom(lightboxZoom > LIGHTBOX_ZOOM_MIN ? LIGHTBOX_ZOOM_MIN : 2);
    });
    lightboxContent.addEventListener('mousedown', (e) => {
      const currentItem = lightboxPlaylist[lightboxCurrentIndex];
      if (!modal || modal.classList.contains('hidden') || !currentItem || currentItem.type !== 'image') return;
      if (lightboxZoom <= LIGHTBOX_ZOOM_MIN || (e.button !== undefined && e.button !== 0)) return;
      lightboxDragging = true;
      lightboxDragStartX = e.clientX;
      lightboxDragStartY = e.clientY;
      lightboxPanStartX = lightboxPanX;
      lightboxPanStartY = lightboxPanY;
      applyLightboxImageTransform();
    });
    window.addEventListener('mousemove', (e) => {
      if (!lightboxDragging) return;
      lightboxPanX = lightboxPanStartX + (e.clientX - lightboxDragStartX);
      lightboxPanY = lightboxPanStartY + (e.clientY - lightboxDragStartY);
      applyLightboxImageTransform();
    });
    window.addEventListener('mouseup', () => {
      if (!lightboxDragging) return;
      lightboxDragging = false;
      applyLightboxImageTransform();
    });
  }

  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        closeMediaLightbox();
      }
    });
  }

  // Navegación drill-down: volver del servidor a la lista unificada
  if (el.btnServerBack) {
    el.btnServerBack.addEventListener('click', closeServer);
  }

  const btnDismissBanner = document.getElementById('btn-dismiss-connection-banner');
  if (btnDismissBanner) {
    btnDismissBanner.addEventListener('click', hideConnectionBanner);
  }
  document.addEventListener('click', (event) => {
    const target = event && event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-external-url]')
      : null;
    if (!target) return;
    const url = target.getAttribute('data-external-url');
    if (url) openExternalLink(event, url);
  });
  const btnRenameContact = document.getElementById('btn-rename-contact');
  const renameForm = document.getElementById('rename-contact-form');
  const renameInput = document.getElementById('rename-contact-input');
  const btnCancelRename = document.getElementById('btn-cancel-rename-contact');
  if (btnRenameContact && renameForm && renameInput) {
    btnRenameContact.addEventListener('click', () => {
      const conv = state.conversations.find(c => c.id === state.activeConversationId);
      renameInput.value = conv && conv.title ? conv.title : '';
      renameForm.classList.remove('hidden');
      renameInput.focus();
    });
  }
  if (btnCancelRename && renameForm) {
    btnCancelRename.addEventListener('click', () => {
      renameForm.classList.add('hidden');
    });
  }
  if (renameForm && renameInput) {
    renameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const newName = renameInput.value.trim();
      const conv = state.conversations.find(c => c.id === state.activeConversationId);
      if (!newName || !conv || !conv.contact_id || !window.conduitAPI?.renameContact) return;
      try {
        const updated = await window.conduitAPI.renameContact(conv.contact_id, newName);
        const finalName = (updated && updated.display_name) ? updated.display_name : newName;
        conv.title = finalName;
        el.activeChatTitle.textContent = formatConversationTitle(conv);
        renameForm.classList.add('hidden');
        state.lastConversationsHash = '';
        renderConversations();
      } catch (err) {
        showConnectionBanner(`No se pudo renombrar el contacto: ${err.message || err}`);
      }
    });
  }

  window.addEventListener('keydown', (e) => {
    const modal = document.getElementById('media-lightbox-modal');
    const isModalOpen = modal && !modal.classList.contains('hidden');

    if (e.key === 'Escape') {
      if (isModalOpen) {
        closeMediaLightbox();
        return;
      }
      if (el.forwardModal && !el.forwardModal.classList.contains('hidden')) {
        closeForwardModal();
        return;
      }
      if (state.infoPanel.open) {
        closeInfoPanel();
        return;
      }
      if (state.activeServerId) {
        closeServer();
      }
      return;
    }

    if (isModalOpen) {
      const currentItem = lightboxPlaylist[lightboxCurrentIndex];
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        lightboxPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        lightboxNext();
      } else if (currentItem && currentItem.type === 'image') {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          lightboxZoomIn();
        } else if (e.key === '-') {
          e.preventDefault();
          lightboxZoomOut();
        } else if (e.key === '0') {
          e.preventDefault();
          resetLightboxZoom();
        }
      }
    }
  });
});
