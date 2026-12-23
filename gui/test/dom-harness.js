// Harness compartido para probar la lógica real de gui/src/app.js sin navegador.
// Simula el DOM mínimo y expone los símbolos internos necesarios para inspeccionar el estado.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP_JS = path.join(__dirname, '..', 'src', 'app.js');

// El stub no implementa un DOM real: guardamos el elemento enfocado para que el código
// que restaura el foco tras re-renderizar (buscador de agregar miembro) sea verificable.
let activeElementStub = null;

function makeEl(id) {
  const classes = new Set();
  const listeners = {};
  return {
    id,
    tagName: id,
    children: [],
    _html: '',
    get className() { return Array.from(classes).join(' '); },
    set className(val) {
      classes.clear();
      if (val) String(val).split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
    },
    style: {
      setProperty(prop, val) { this[prop] = String(val); },
      getPropertyValue(prop) { return this[prop] || ''; },
    },
    dataset: {},
    value: '',
    textContent: '',
    blur() { if (activeElementStub === this) activeElementStub = null; },
    setSelectionRange() {},
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      contains: c => classes.has(c),
      // Replica la firma del DOM: toggle(token, force) respeta `force` cuando se pasa.
      toggle: (c, force) => {
        const shouldAdd = force === undefined ? !classes.has(c) : Boolean(force);
        if (shouldAdd) classes.add(c); else classes.delete(c);
        return shouldAdd;
      },
    },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    prepend(child) { child.parentNode = this; this.children.unshift(child); return child; },
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    },
    remove() {
      if (this.parentNode && this.parentNode.children) {
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
      }
    },
    addEventListener(evt, cb) {
      if (!listeners[evt]) listeners[evt] = [];
      listeners[evt].push(cb);
    },
    removeEventListener(evt, cb) {
      if (!listeners[evt]) return;
      const idx = listeners[evt].indexOf(cb);
      if (idx >= 0) listeners[evt].splice(idx, 1);
    },
    _listeners: listeners,
    // `extra` permite simular el target de un click delegado sin alterar el default histórico.
    click(extra) {
      const makeEvent = () => ({ stopPropagation() {}, preventDefault() {}, ...(extra || {}) });
      if (typeof this.onclick === 'function') this.onclick(makeEvent());
      if (listeners['click']) {
        listeners['click'].forEach(cb => cb(makeEvent()));
      }
    },
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k]; },
    focus() { activeElementStub = this; },
    scrollTo() {},
    querySelector(sel) {
      if (sel && sel.includes('[data-msg-id="')) {
        const m = sel.match(/\[data-msg-id="([^"]+)"\]/);
        if (m) return this.children.find(c => c.dataset && c.dataset.msgId === m[1]) || null;
      }
      if (sel && sel.includes('[data-remote-id="')) {
        const m = sel.match(/\[data-remote-id="([^"]+)"\]/);
        if (m) return this.children.find(c => c.dataset && c.dataset.remoteId === m[1]) || null;
      }
      if (this.id === 'daemon-status-indicator' && sel && sel.includes('status-dot')) {
        return makeEl('status-dot');
      }
      // Contenedor de adjuntos: devuelve una vista con escritura que reemplaza el bloque dentro del HTML de la fila.
      if (sel === '.msg-attachments' && this._html) {
        const view = attachmentsBlockView(this);
        if (view) return view;
      }
      if (sel && sel.startsWith('.')) {
        const cls = sel.slice(1);
        const found = this.children.find(c => c.classList && c.classList.contains(cls));
        if (found) return found;
        for (const child of this.children) {
          if (child.querySelector) {
            const nested = child.querySelector(sel);
            if (nested) return nested;
          }
        }
        if (this._html && !this._html.includes(cls)) return null;
        if (this._html && this._html.includes(cls)) {
          const el = makeEl(cls);
          el.innerHTML = this._html;
          return el;
        }
      }
      return makeEl('nested');
    },
    querySelectorAll(sel) {
      const results = [];
      function search(node) {
        if (!node) return;
        if (sel && sel.startsWith('.')) {
          const cls = sel.slice(1);
          if (node.classList && node.classList.contains(cls)) {
            results.push(node);
          }
        }
        if (Array.isArray(node.children)) {
          node.children.forEach(search);
        }
      }
      if (Array.isArray(this.children)) {
        this.children.forEach(search);
      }
      return results;
    },
    get innerHTML() {
      if (!this.children || this.children.length === 0) return this._html;
      return this._html + this.children.map(c => c.innerHTML || c._html || '').join('');
    },
    set innerHTML(v) { this._html = v; if (v === '') this.children = []; },
  };
}

// Ubica `<div class="msg-attachments">…</div>` (con balance de divs) en el HTML de `owner`
// y expone un elemento cuyo innerHTML lee/escribe solo ese bloque.
function attachmentsBlockView(owner) {
  const html = owner._html;
  const open = html.indexOf('<div class="msg-attachments">');
  if (open < 0) return null;
  const innerStart = open + '<div class="msg-attachments">'.length;
  let depth = 1;
  let i = innerStart;
  const re = /<div\b|<\/div>/g;
  re.lastIndex = innerStart;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) { i = m.index; break; }
  }
  if (depth !== 0) return null;
  const view = makeEl('msg-attachments');
  Object.defineProperty(view, 'innerHTML', {
    get() { return owner._html.slice(innerStart, i); },
    set(v) { owner._html = owner._html.slice(0, innerStart) + v + owner._html.slice(i); },
  });
  return view;
}

// Crea un entorno aislado con app.js ejecutándose contra datos de prueba.
function createHarness(fixtures = {}) {
  const {
    conversations = [],
    contacts = [],
    accounts = [],
    plugins = [],
    identityResults = [],
    pinnedMessages = {},
  } = fixtures;

  const calls = { merge: [], identity: [], syncContacts: [], startChat: [], getConversationDetails: [], alerts: [], sendMessage: [], sendReaction: [], sendVote: [], sendPoll: [], closePoll: [], getPollVoters: [], forwardMessage: [], sendChatAction: [], saveDraft: [], clearDraft: [], listDrafts: [], updateConversationState: [], deleteConversation: [], clearConversation: [], listFolders: [], updateFolder: [], deleteFolder: [], applyShellSettings: [], setUnreadBadge: [], sendLocation: [], sendSharedContact: [], clickButton: [], editMessage: [], deleteMessage: [], pinMessage: [], getPinnedMessages: [], installPlugin: [], uninstallPlugin: [], updatePlugin: [], togglePlugin: [], checkUpdates: [], markPluginsSeen: [], getAppInfo: [], checkAppUpdate: [], downloadAppUpdate: [], installAppUpdate: [], saveTemp: [], pickFiles: [], readClipboardMedia: [], downloadAttachment: [], saveAttachmentAs: [], openExternal: [], openPath: [], fetchLinkPreview: [], addGroupMember: [], removeGroupMember: [], setGroupMemberRole: [], leaveGroup: [], searchDirectory: [], listStatuses: [], sendEventRsvp: [], createGroup: [], updateGroupInfo: [], manageInviteLink: [], manageGroupMember: [], listForumTopics: [], manageForumTopic: [], getPostComments: [], listBotCommands: [], sendInteractiveMessage: [], sendScheduledMessage: [], listScheduledMessages: [], cancelScheduledMessage: [], blockContact: [], updateOwnProfile: [], submitAuthStep: [] };
  const appUpdateListeners = [];

  const registry = new Map();
  const docListeners = {};
  const winListeners = {};
  const documentStub = {
    _ready: [],
    getElementById(id) {
      if (!registry.has(id)) registry.set(id, makeEl(id));
      return registry.get(id);
    },
    querySelectorAll() { return []; },
    querySelector() { return makeEl('q'); },
    createElement(tag) { return makeEl(tag); },
    // Foco/visibilidad configurables desde los tests (por defecto: ventana visible y con foco).
    _focused: true,
    visibilityState: 'visible',
    hasFocus() { return documentStub._focused; },
    addEventListener(evt, cb) {
      if (evt === 'DOMContentLoaded') documentStub._ready.push(cb);
      (docListeners[evt] = docListeners[evt] || []).push(cb);
    },
    get activeElement() { return activeElementStub; },
    set activeElement(el) { activeElementStub = el; },
    body: makeEl('body'),
    documentElement: makeEl('html'),
  };

  let eventListeners = [];
  let openConversationListeners = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    document: documentStub,
    Blob,
    MediaRecorder: class MockMediaRecorder {
      constructor(stream, options = {}) {
        this.stream = stream;
        this.mimeType = options.mimeType || 'audio/webm;codecs=opus';
        this.state = 'inactive';
        this.ondataavailable = null;
        this.onstop = null;
      }
      static isTypeSupported(type) {
        return Boolean(type && (type.includes('webm') || type.includes('ogg')));
      }
      start(timeslice) {
        this.state = 'recording';
        if (this.ondataavailable) {
          this.ondataavailable({ data: new Blob(['mock-audio-chunk'], { type: this.mimeType }) });
        }
      }
      stop() {
        this.state = 'inactive';
        if (this.ondataavailable) {
          this.ondataavailable({ data: new Blob(['mock-audio-chunk-2'], { type: this.mimeType }) });
        }
        if (this.onstop) this.onstop();
      }
    },
    navigator: {
      clipboard: { writeText: async () => {} },
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => {} }]
        })
      }
    },
    alert: (msg) => { calls.alerts.push(String(msg)); },
    addEventListener(name, fn) {
      if (name === 'DOMContentLoaded') {
        documentStub._ready.push(fn);
      }
      (winListeners[name] = winListeners[name] || []).push(fn);
    },
    conduitAPI: {
      getStatus: async () => fixtures.status || ({ core_version: 'test', protocol_version: 1, tui_version: '' }),
      getDaemonInfo: async () => ({ isOwned: true, isRunning: true, port: 50051 }),
      restartDaemon: async () => ({ success: true }),
      restartApp: async () => ({ success: true }),
      listConversations: async () => conversations,
      getMessages: async (convId, limit, beforeId) => {
        calls.getMessages = calls.getMessages || [];
        calls.getMessages.push([convId, limit, beforeId]);
        if (typeof fixtures.getMessages === 'function') {
          return fixtures.getMessages(convId, limit, beforeId);
        }
        if (fixtures.messages) {
          if (Array.isArray(fixtures.messages)) return fixtures.messages;
          if (fixtures.messages[convId]) return fixtures.messages[convId];
        }
        return [];
      },
      getPinnedMessages: async (convId) => {
        calls.getPinnedMessages.push(convId);
        if (typeof fixtures.getPinnedMessages === 'function') {
          return fixtures.getPinnedMessages(convId);
        }
        if (fixtures.pinnedMessages) {
          if (Array.isArray(fixtures.pinnedMessages)) return fixtures.pinnedMessages;
          if (fixtures.pinnedMessages[convId]) return fixtures.pinnedMessages[convId];
        }
        return [];
      },
      markConversationRead: async (conversationId) => {
        calls.markConversationRead = calls.markConversationRead || [];
        calls.markConversationRead.push(conversationId);
        return { success: true, marked_count: 0 };
      },
      listAccounts: async () => accounts,
      listPlugins: async () => plugins,
      listContacts: async () => (typeof fixtures.listContacts === 'function' ? fixtures.listContacts() : contacts),
      getConversationDetails: async (conversationId, refresh) => {
        calls.getConversationDetails.push([conversationId, refresh]);
        if (typeof fixtures.getConversationDetails === 'function') {
          return fixtures.getConversationDetails(conversationId, refresh);
        }
        const map = fixtures.conversationDetails || {};
        const result = map[conversationId];
        if (result === 'reject') throw new Error('conduitd no responde');
        return result || null;
      },
      syncContacts: async (provider, accountId) => {
        calls.syncContacts.push([provider, accountId]);
        if (typeof fixtures.syncContacts === 'function') {
          return fixtures.syncContacts(provider, accountId);
        }
        return fixtures.syncResult || { synced_count: contacts.length, unified_count: 1 };
      },
      // Acciones de admin de grupo: cada fixture puede devolver el payload de detalles
      // que confirmaría el proveedor o lanzar el rechazo que se quiera simular.
      addGroupMember: async (conversationId, contactId, remoteId, displayName) => {
        calls.addGroupMember.push([conversationId, contactId, remoteId, displayName]);
        if (typeof fixtures.addGroupMember === 'function') {
          return fixtures.addGroupMember(conversationId, contactId, remoteId, displayName);
        }
        return fixtures.groupAdminResult || null;
      },
      removeGroupMember: async (conversationId, remoteId) => {
        calls.removeGroupMember.push([conversationId, remoteId]);
        if (typeof fixtures.removeGroupMember === 'function') {
          return fixtures.removeGroupMember(conversationId, remoteId);
        }
        return fixtures.groupAdminResult || null;
      },
      setGroupMemberRole: async (conversationId, remoteId, role) => {
        calls.setGroupMemberRole.push([conversationId, remoteId, role]);
        if (typeof fixtures.setGroupMemberRole === 'function') {
          return fixtures.setGroupMemberRole(conversationId, remoteId, role);
        }
        return fixtures.groupAdminResult || null;
      },
      leaveGroup: async (conversationId) => {
        calls.leaveGroup.push(conversationId);
        if (typeof fixtures.leaveGroup === 'function') {
          return fixtures.leaveGroup(conversationId);
        }
        return fixtures.groupAdminResult || null;
      },
      createGroup: async (accountId, title, description, participants) => {
        calls.createGroup.push([accountId, title, description, participants]);
        return { success: true, conversation: { id: 'wa:group-new', title, is_group: true } };
      },
      updateGroupInfo: async (conversationId, title, description, avatarPath, setTitle, setDescription) => {
        calls.updateGroupInfo.push([conversationId, title, description, avatarPath, setTitle, setDescription]);
        return { success: true, conversation: { id: conversationId, title, description } };
      },
      manageInviteLink: async (conversationId, action, link, accountId) => {
        calls.manageInviteLink.push([conversationId, action, link, accountId]);
        return { success: true, link: `https://chat.example/${action}` };
      },
      manageGroupMember: async (conversationId, remoteId, action, duration) => {
        calls.manageGroupMember.push([conversationId, remoteId, action, duration]);
        return { success: true };
      },
      listForumTopics: async (conversationId, refresh) => {
        calls.listForumTopics.push([conversationId, refresh]);
        return { topics: [{ id: '1', title: 'General', closed: false }, { id: '2', title: 'Anuncios', closed: true, pinned: true }] };
      },
      manageForumTopic: async (conversationId, action, topicId, title, icon, pinned, hidden) => {
        calls.manageForumTopic.push([conversationId, action, topicId, title, icon, pinned, hidden]);
        return { success: true, topics: [{ id: topicId || '3', title: title || 'Nuevo' }] };
      },
      getPostComments: async (conversationId, messageId, limit, offset) => {
        calls.getPostComments.push([conversationId, messageId, limit, offset]);
        return { comments: [{ id: 'comment-1', body: 'Buen post' }], discussion_chat_id: '-100' };
      },
      listBotCommands: async (conversationId) => {
        calls.listBotCommands.push([conversationId]);
        return { commands: [{ command: 'start', description: 'Iniciar', source: 'builtin' }, { command: 'schedule', description: 'Programar', source: 'builtin' }] };
      },
      sendInteractiveMessage: async (conversationId, kind, body, title, footer, buttons, sections) => {
        calls.sendInteractiveMessage.push([conversationId, kind, body, title, footer, buttons, sections]);
        return { success: true, message: { id: 'interactive-1', conversation_id: conversationId, body, button_rows: [{ buttons: buttons.map(b => ({ id: b.id, text: b.text })) }] } };
      },
      sendScheduledMessage: async (conversationId, body, replyTo, scheduleAtUnix, silent) => {
        calls.sendScheduledMessage.push([conversationId, body, replyTo, scheduleAtUnix, silent]);
        return { id: 'sched-1', conversation_id: conversationId, body, schedule_at_unix: scheduleAtUnix, silent };
      },
      listScheduledMessages: async (conversationId) => {
        calls.listScheduledMessages.push([conversationId]);
        return { messages: [{ id: 'sched-1', conversation_id: conversationId, body: 'futuro', schedule_at_unix: 1700000000 }] };
      },
      cancelScheduledMessage: async (id) => {
        calls.cancelScheduledMessage.push([id]);
        return { success: true };
      },
      blockContact: async (conversationId, contactId, blocked) => {
        calls.blockContact.push([conversationId, contactId, blocked]);
        return { success: true };
      },
      updateOwnProfile: async (accountId, displayName, bio, avatarPath, setDisplayName, setBio) => {
        calls.updateOwnProfile.push([accountId, displayName, bio, avatarPath, setDisplayName, setBio]);
        return { success: true, display_name: displayName, bio };
      },
      submitAuthStep: async (accountId, stepId, value) => {
        calls.submitAuthStep.push([accountId, stepId, value]);
        return { success: true, stepId, message: 'Paso recibido' };
      },
      listStatuses: async (accountId) => {
        calls.listStatuses.push([accountId]);
        return { statuses: [{ id: 'st-1', provider: 'whatsapp', sender_name: 'Ana', text: 'Estado de prueba', content_type: 'text', posted_at_unix: 1700000000 }] };
      },
      sendEventRsvp: async (conversationId, messageId, response) => {
        calls.sendEventRsvp.push([conversationId, messageId, response]);
        return { success: true };
      },
      searchDirectory: async (accountId, query, limit) => {
        calls.searchDirectory.push([accountId, query, limit]);
        if (typeof fixtures.searchDirectory === 'function') {
          return fixtures.searchDirectory(accountId, query, limit);
        }
        return fixtures.directoryResult || { entries: [], error: '' };
      },
      startChat: async (contactId, channelId) => {
        calls.startChat.push([contactId, channelId]);
        if (typeof fixtures.startChat === 'function') {
          return fixtures.startChat(contactId, channelId);
        }
        return {
          id: `conv-${contactId}`,
          contact_id: contactId,
          title: (contacts.find(c => c.id === contactId) || {}).display_name || 'Chat',
          active_channel_id: channelId,
          is_group: false,
        };
      },
      getSettings: async () => ({}),
      onEvent: (cb) => {
        eventListeners.push(cb);
        return () => {
          eventListeners = eventListeners.filter(l => l !== cb);
        };
      },
      searchMessages: async (q) => {
        calls.searchMessages = calls.searchMessages || [];
        calls.searchMessages.push(q);
        if (typeof fixtures.searchMessages === 'function') {
          return fixtures.searchMessages(q);
        }
        return fixtures.searchedMessages || [];
      },
      findContactsByIdentity: async () => identityResults,
      mergeContacts: async (primaryId, secondaryId) => {
        calls.merge.push([primaryId, secondaryId]);
        return {};
      },
      setContactIdentity: async (contactId, email, phone) => {
        calls.identity.push([contactId, email, phone]);
        return {};
      },
      sendMessage: async (conversationId, body, targetChannelId, replyToMessageId, attachments) => {
        calls.sendMessage.push([conversationId, body, targetChannelId, replyToMessageId, attachments]);
        return {
          id: `sent-${calls.sendMessage.length}`,
          conversation_id: conversationId,
          body,
          sender_type: 'me',
          sent_at_unix: 1700000000,
          attachments: [],
        };
      },
      sendReaction: async (messageId, emoji) => {
        calls.sendReaction.push([messageId, emoji]);
        return { success: true };
      },
      sendVote: async (messageId, selectedOptions) => {
        calls.sendVote.push([messageId, selectedOptions]);
        return { success: true };
      },
      sendPoll: async (...args) => {
        calls.sendPoll.push(args);
        return {
          success: true,
          id: `poll-sent-${calls.sendPoll.length}`,
          poll: {
            question: args[1],
            selectable_count: args[3],
            options: (args[2] || []).map((text, i) => ({ id: String(i), text, vote_count: 0 })),
            total_votes: 0,
            is_closed: false,
          },
        };
      },
      closePoll: async (messageId) => {
        calls.closePoll.push([messageId]);
        return { success: true, poll: { question: 'Encuesta', options: [], is_closed: true, total_votes: 0 } };
      },
      getPollVoters: async (messageId, optionId, limit) => {
        calls.getPollVoters.push([messageId, optionId, limit]);
        return { success: true, voters: fixtures.pollVoters || [{ user_id: 'u1', display_name: 'Ana' }], has_more: false };
      },
      clickButton: async (messageId, buttonId, buttonText) => {
        calls.clickButton.push([messageId, buttonId, buttonText]);
        return { success: true, feedback_message: 'Confirmado' };
      },
      editMessage: async (messageId, newBody) => {
        calls.editMessage.push([messageId, newBody]);
        return { id: messageId, body: newBody, is_edited: true };
      },
      deleteMessage: async (messageId, forEveryone) => {
        calls.deleteMessage.push([messageId, forEveryone]);
        return { success: true };
      },
      forwardMessage: async (messageIds, targetConversationId, dropAuthor, silent) => {
        calls.forwardMessage.push([messageIds, targetConversationId, dropAuthor, silent]);
        return { success: fixtures.forwardMessageSuccess === true, messages: [] };
      },
      sendChatAction: async (conversationId, action) => {
        calls.sendChatAction.push([conversationId, action]);
        return { success: true };
      },
      saveDraft: async (conversationId, body, replyToMessageId) => {
        calls.saveDraft.push([conversationId, body, replyToMessageId]);
        return { success: true };
      },
      clearDraft: async (conversationId) => {
        calls.clearDraft.push([conversationId]);
        return { success: true };
      },
      listDrafts: async () => {
        calls.listDrafts.push([]);
        return { drafts: fixtures.drafts || [] };
      },
      updateConversationState: async (conversationId, statePatch) => {
        calls.updateConversationState.push([conversationId, statePatch]);
        const base = { id: conversationId, archived: false, muted_until_unix: 0, pinned: false, unread_marked: false, disappearing_ttl_seconds: 0 };
        return { success: true, conversation: { ...base, ...(statePatch || {}) } };
      },
      deleteConversation: async (conversationId) => {
        calls.deleteConversation.push([conversationId]);
        return { success: true };
      },
      clearConversation: async (conversationId, keepStarred) => {
        calls.clearConversation.push([conversationId, keepStarred]);
        return { success: true };
      },
      listFolders: async (accountId) => {
        calls.listFolders.push([accountId]);
        return { folders: fixtures.folders || [], error_message: '' };
      },
      updateFolder: async (folder) => {
        calls.updateFolder.push([folder]);
        return { success: true, folder };
      },
      deleteFolder: async (folderId) => {
        calls.deleteFolder.push([folderId]);
        return { success: true };
      },
      applyShellSettings: async (settings) => {
        calls.applyShellSettings.push([settings]);
        return { success: true };
      },
      setUnreadBadge: async (count) => {
        calls.setUnreadBadge.push([count]);
        return { success: true };
      },
      sendLocation: async (conversationId, latitude, longitude, title, address) => {
        calls.sendLocation.push([conversationId, latitude, longitude, title, address]);
        return {
          id: `loc-${calls.sendLocation.length}`,
          conversation_id: conversationId,
          sender_type: 'me',
          content_type: 'location',
          body: title || 'Ubicación',
          location: { latitude, longitude, title, address },
          sent_at_unix: 1700000000,
          attachments: [],
        };
      },
      sendSharedContact: async (conversationId, displayName, phoneNumber, vcard) => {
        calls.sendSharedContact.push([conversationId, displayName, phoneNumber, vcard]);
        return {
          id: `contact-${calls.sendSharedContact.length}`,
          conversation_id: conversationId,
          sender_type: 'me',
          content_type: 'contact',
          body: displayName,
          shared_contact: { display_name: displayName, phone_number: phoneNumber, vcard: vcard || '' },
          sent_at_unix: 1700000000,
          attachments: [],
        };
      },
      pinMessage: async (messageId, pinned) => {
        calls.pinMessage.push([messageId, pinned]);
        return { success: true, is_pinned: pinned };
      },
      installPlugin: async (pluginId, version) => {
        calls.installPlugin.push([pluginId, version]);
        return { success: true, message: `Plugin ${pluginId} instalado` };
      },
      uninstallPlugin: async (pluginId) => {
        calls.uninstallPlugin.push([pluginId]);
        return { success: true, message: `Plugin ${pluginId} desinstalado` };
      },
      updatePlugin: async (pluginId, all) => {
        calls.updatePlugin.push([pluginId, all]);
        return { success: true, message: 'Actualización completada', results: [] };
      },
      togglePlugin: async (pluginId, enabled) => {
        calls.togglePlugin.push([pluginId, enabled]);
        return { success: true };
      },
      checkUpdates: async (forceRefresh, guiVersion) => {
        calls.checkUpdates.push([forceRefresh, guiVersion]);
        return fixtures.updatesResponse || {
          registry_reachable: true,
          core_latest_version: '',
          core_release_url: '',
          core_update_available: false,
          gui_latest_version: '',
          gui_release_url: '',
          gui_update_available: false,
          plugins: plugins,
          updates_available_count: 0,
          new_plugins_count: 0,
          checked_at: '',
        };
      },
      markPluginsSeen: async (pluginIds) => {
        calls.markPluginsSeen.push([pluginIds]);
        return { success: true };
      },
      getAppInfo: async () => {
        calls.getAppInfo.push(true);
        return fixtures.appInfo || {
          version: '0.1.1',
          platform: 'linux',
          packagingMode: 'dev',
          selfUpdateSupported: false,
        };
      },
      checkAppUpdate: async () => {
        calls.checkAppUpdate.push(true);
        return fixtures.appUpdateCheck || { supported: false, packagingMode: 'dev', updateAvailable: false };
      },
      downloadAppUpdate: async () => {
        calls.downloadAppUpdate.push(true);
        return { supported: false, started: false };
      },
      installAppUpdate: async () => {
        calls.installAppUpdate.push(true);
        return { supported: false, installed: false };
      },
      onAppUpdateEvent: (cb) => {
        appUpdateListeners.push(cb);
        return () => {
          const idx = appUpdateListeners.indexOf(cb);
          if (idx >= 0) appUpdateListeners.splice(idx, 1);
        };
      },
      openPath: async (filePath) => {
        calls.openPath.push(filePath);
        return true;
      },
      openExternal: async (url) => {
        calls.openExternal.push(url);
        return true;
      },
      fetchLinkPreview: async (url) => {
        calls.fetchLinkPreview.push(url);
        const map = fixtures.linkPreviews || {};
        return map[url] || null;
      },
      downloadAttachment: async (attachmentId, wait) => {
        calls.downloadAttachment.push([attachmentId, wait]);
        if (wait) {
          return { id: attachmentId, download_status: 'cached', local_path: `/tmp/conduit-harness/${attachmentId}` };
        }
        return { id: attachmentId, download_status: 'downloading' };
      },
      saveAttachmentAs: async (attachment) => {
        calls.saveAttachmentAs.push(attachment);
        return fixtures.saveResult || { canceled: false, path: '/tmp/out/' + attachment.file_name };
      },
      pickFiles: async () => {
        calls.pickFiles.push(true);
        return [];
      },
      readClipboardMedia: async () => {
        calls.readClipboardMedia.push(true);
        return fixtures.clipboardMedia || [];
      },
      // Electron 33: File.path no existe, el path se resuelve con webUtils.getPathForFile.
      getPathForFile: (file) => (file && file.path) || '',
      saveTempAttachment: async (buffer, name) => {
        calls.saveTemp.push([buffer, name]);
        return `/tmp/conduit-harness/${name}`;
      },
      saveVoiceNote: async (buffer, mimeType) => {
        calls.saveVoiceNote = calls.saveVoiceNote || [];
        calls.saveVoiceNote.push([buffer, mimeType]);
        const name = `voice-note-${Date.now()}.ogg`;
        return {
          path: `/tmp/conduit-harness/${name}`,
          name,
          mimeType: 'audio/ogg; codecs=opus',
          size: (buffer && buffer.byteLength) || 1024
        };
      },
      showNotification: async (opts) => {
        calls.showNotification = calls.showNotification || [];
        calls.showNotification.push(opts);
        return { supported: true, shown: true };
      },
      flashFrame: async (flag) => {
        calls.flashFrame = calls.flashFrame || [];
        calls.flashFrame.push(flag);
        return true;
      },
      onOpenConversation: (cb) => {
        openConversationListeners.push(cb);
        return () => {
          openConversationListeners = openConversationListeners.filter(l => l !== cb);
        };
      },
    },
  };
  // En el renderer real `window` ES el objeto global; el sandbox replica esa identidad
  // para que las asignaciones `window.fn = ...` queden accesibles como funciones globales.
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);

  const exports = [
    'state', 'el',
    'openServer', 'closeServer', 'renderConversations',
    'renderContactsList', 'syncAllContacts', 'startChatWithChannel', 'loadContacts',
    // Panel de información de contacto y grupo
    'openActiveConversationInfo', 'openContactInfoPanel', 'openGroupInfoPanel',
    'openMessageSenderInfo', 'senderLabelHTML',
    'closeInfoPanel', 'startChatFromInfo', 'handleContactsListClick',
    // Acciones de admin de grupo
    'renderGroupInfoPanel', 'renderCurrentInfoPanel', 'groupAdminGate', 'isConversationLeft',
    'updateComposerLeftState', 'toggleAddMemberPicker', 'setAddMemberQuery', 'addMemberCandidates',
    'searchGroupDirectory', 'addGroupMemberCandidate', 'promoteGroupMember', 'demoteGroupMember',
    'requestRemoveGroupMember', 'requestLeaveGroup', 'confirmInfoAction', 'cancelInfoConfirm',
    'renderAccountsGrid', 'syncAccountCredentialFields', 'buildAccountCredentials', 'qrCopyFor',
    // Composer multimedios
    'handleSendMessage', 'addPendingAttachment', 'removePendingAttachment',
    'getPendingAttachments', 'clearPendingAttachments', 'renderPendingAttachments',
    'addFilesFromFileList', 'detectMimeType', 'classifyAttachmentType',
    'insertEmojiAtCursor', 'toggleEmojiPanel',
    // Citas y Reacciones
    'renderMessages', 'setReplyTarget', 'clearReply', 'toggleReaction', 'isOnlyEmojis',
    // Encuestas (Polls)
    'handleVotePoll',
    // Fase 2: reacciones completas, copia y selección múltiple
    'copyMessageText', 'openReactionPopover', 'closeReactionPopover', 'openReactionPicker', 'closeReactionPicker',
    'toggleSelectionMode', 'toggleMessageSelection', 'bulkCopySelected', 'bulkForwardSelected', 'bulkDeleteSelected',
    // Fase 3: filtros rápidos, carpetas, menú contextual de chat y búsqueda en chat
    'openConversationMenu', 'closeConversationMenu', 'renderConversationMenu', 'applyConversationMenuAction', 'updateConversationStateUI',
    'setQuickFilter', 'setActiveFolder', 'renderQuickFilterBar', 'renderFoldersBar', 'loadFolders',
    'openInChatSearch', 'closeInChatSearch', 'runInChatSearch', 'stepInChatSearch', 'updateInChatSearchCounter', 'isConversationMuted',
    'visibleConversationsForShortcuts', 'cycleConversationShortcut',
    'applyLanguageAndTimezone', 'notifyShellSettings', 'formatClockTime', 'updateUnreadBadge', 'chatOrgModule', 'cssEscapeId',
    'renderMessageBodyHTML', 'applyComposerFormat', 'wireComposerFormatBar',
    'toggleComposerToolsMenu', 'toggleComposerFormatBar', 'updateComposerToolsIndicator',
    'renderGuardedAttachmentHTML', 'revealGuardedMedia', 'copySharedContactPhone',
    'sendLocationMessage', 'sendSharedContactMessage', 'shareCurrentLocation', 'shareActiveContact',
    'formatDurationSeconds', 'buildAudioWaveformBarsHTML',
    // Botones Interactivos
    'handleClickButton',
    // Edición, Borrado y Fijado
    'startEditMessage', 'cancelEditMessage', 'handleDeleteMessage', 'handlePinMessage', 'updatePinnedBanner',
    // Plugins, Estado, Acerca de y Ajustes
    'renderPlugins', 'loadPlugins', 'updatePluginsBadge', 'checkDaemonStatus', 'loadAboutInfo', 'checkForUpdates', 'applySettingsUI', 'applySettingsToForm', 'saveSettingsFromForm',
    // Lecturas y sincronización
    'markActiveConversationAsRead', 'setupRealtimeEvents',
    // Adjuntos a demanda
    'renderAttachmentHTML', 'downloadAttachmentFromCard', 'saveAttachmentFromUI',
    // Búsqueda y reenvío
    'handleSearch', 'renderSearchResults',
    'openForwardModal', 'closeForwardModal', 'filterForwardConversations', 'forwardMessageToConversation',
    // Grabador de notas de voz
    'startVoiceRecording', 'cancelVoiceRecording', 'stopAndSendVoiceRecording', 'formatRecordingTime', 'getSupportedAudioMimeType',
    // Notificaciones de escritorio y navegación
    'shouldNotifyMessage', 'buildNotificationPayload', 'handleDesktopNotification', 'selectConversation',
    'closeSidePanelToChat',
    'renderCallEventHTML', 'renderEventCardHTML', 'sendEventRsvpFlow', 'handleEventRsvpClick', 'renderStatusesHTML', 'loadStatuses', 'validateMiniAppURL', 'openMiniApp', 'closeMiniApp', 'conversationChannelBadge', 'communityLabel', 'renderCommunityHeaderHTML', 'formatCallDuration',
    'updateCommandAutocomplete', 'applySlashCommandSuggestion', 'toggleSilentSend', 'createGroupFlow', 'updateGroupInfoFlow', 'manageInviteLinkFlow', 'moderateGroupMemberFlow', 'loadForumTopics', 'manageForumTopicFlow', 'loadPostComments', 'sendInteractiveFlow', 'scheduleMessageFromComposer', 'listScheduledMessages', 'cancelScheduledMessage', 'blockActiveContact', 'saveOwnProfileFlow', 'handleAuthStepRequiredEvent', 'submitActiveAuthStep', 'handleGroupUpdatedEvent', 'renderForumTopicsHTML',
  ];
  const orgModulePath = path.join(__dirname, '..', 'src', 'js', 'chat-organization.js');
  const richTextPath = path.join(__dirname, '..', 'src', 'js', 'rich-text.js');
  const phase5Path = path.join(__dirname, '..', 'src', 'js', 'phase5.js');
  const phase6Path = path.join(__dirname, '..', 'src', 'js', 'phase6.js');
  const source = (fs.existsSync(orgModulePath) ? fs.readFileSync(orgModulePath, 'utf8') + '\n;' : '')
    + (fs.existsSync(richTextPath) ? fs.readFileSync(richTextPath, 'utf8') + '\n;' : '')
    + (fs.existsSync(phase5Path) ? fs.readFileSync(phase5Path, 'utf8') + '\n;' : '')
    + (fs.existsSync(phase6Path) ? fs.readFileSync(phase6Path, 'utf8') + '\n;' : '')
    + fs.readFileSync(APP_JS, 'utf8')
    + '\n;' + exports.map(name => `globalThis.__${name} = typeof ${name} !== 'undefined' ? ${name} : undefined;`).join(' ');

  vm.runInContext(source, sandbox, { filename: 'app.js' });

  async function start() {
    await Promise.all(documentStub._ready.map(cb => cb()));
    await new Promise(r => setTimeout(r, 20));
  }

  const api = {
    documentStub,
    sandbox,
    calls,
    start,
    triggerOpenConversation: (convId) => {
      openConversationListeners.forEach(cb => cb(convId));
    },
    // Simula el estado de la ventana y dispara los eventos de foco/visibilidad.
    setWindowState: ({ focused, visibility }) => {
      if (focused !== undefined) documentStub._focused = focused;
      if (visibility !== undefined) documentStub.visibilityState = visibility;
    },
    fireWindowEvent: (name, extra = {}) => (winListeners[name] || []).forEach(fn => fn({ type: name, preventDefault() {}, stopPropagation() {}, ...extra })),
    fireDocumentEvent: (name, extra = {}) => (docListeners[name] || []).forEach(fn => fn({ type: name, preventDefault() {}, stopPropagation() {}, ...extra })),
    emitEvent: (envelope) => {
      eventListeners.forEach(fn => fn(envelope));
    },
    emitAppUpdateEvent: (evt) => {
      appUpdateListeners.forEach(fn => fn(evt));
    }
  };
  exports.forEach(name => { api[name] = sandbox[`__${name}`]; });
  return api;
}

// Contador de aserciones con salida legible.
function createChecker() {
  let failures = 0;
  return {
    check(name, cond, detail) {
      if (cond) {
        console.log(`PASS  ${name}`);
      } else {
        console.log(`FAIL  ${name}${detail ? ' :: ' + detail : ''}`);
        failures++;
      }
    },
    finish() {
      console.log(failures === 0 ? '\nRESULT: ALL_CHECKS_PASSED' : `\nRESULT: ${failures} FAILURES`);
      process.exit(failures === 0 ? 0 : 1);
    },
  };
}

module.exports = { createHarness, createChecker, makeEl };
