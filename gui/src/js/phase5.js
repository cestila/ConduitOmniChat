// Fase 5 — grupos, foros, comandos, mensajes programados, interactivos, perfil,
// bloqueo y autenticación interactiva. Se carga antes de app.js y usa
// window.conduitAPI (shim Tauri) sin tocar el estado interno de app.js salvo
// helpers globales opcionales.

const PHASE5_BUILTIN_COMMANDS = [
  { command: 'start', description: 'Iniciar la conversación con el bot', source: 'builtin' },
  { command: 'help', description: 'Mostrar la ayuda disponible', source: 'builtin' },
  { command: 'clear', description: 'Limpiar el historial de la conversación', source: 'builtin' },
  { command: 'search', description: 'Buscar mensajes en esta conversación', source: 'builtin' },
  { command: 'mute', description: 'Silenciar la conversación', source: 'builtin' },
  { command: 'unmute', description: 'Quitar el silencio de la conversación', source: 'builtin' },
  { command: 'pin', description: 'Fijar la conversación', source: 'builtin' },
  { command: 'unpin', description: 'Desfijar la conversación', source: 'builtin' },
  { command: 'poll', description: 'Crear una encuesta', source: 'builtin' },
  { command: 'location', description: 'Compartir una ubicación', source: 'builtin' },
  { command: 'contact', description: 'Compartir un contacto', source: 'builtin' },
  { command: 'schedule', description: 'Programar un mensaje', source: 'builtin' },
  { command: 'interactive', description: 'Enviar botones o lista interactiva', source: 'builtin' },
  { command: 'block', description: 'Bloquear al contacto', source: 'builtin' },
  { command: 'unblock', description: 'Desbloquear al contacto', source: 'builtin' },
  { command: 'settings', description: 'Abrir la configuración', source: 'builtin' },
];

const phase5State = {
  silentSend: false,
  authStep: null,
  lastCommands: [],
  forumTopics: [],
  lastComments: [],
  scheduled: [],
};

function phase5ActiveConversationId() {
  try {
    if (typeof state !== 'undefined' && state && state.activeConversationId) return state.activeConversationId;
  } catch (_) {}
  return '';
}

function phase5NormalizeCommands(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.commands)) return raw.commands;
  return [];
}

async function phase5FetchCommands(conversationId) {
  const convId = conversationId || phase5ActiveConversationId();
  let commands = PHASE5_BUILTIN_COMMANDS;
  if (window.conduitAPI && typeof window.conduitAPI.listBotCommands === 'function') {
    try {
      const res = await window.conduitAPI.listBotCommands(convId);
      const fetched = phase5NormalizeCommands(res);
      if (fetched.length > 0) commands = fetched;
    } catch (_) {}
  }
  phase5State.lastCommands = commands;
  return commands;
}

function phase5SlashQuery(text) {
  const value = String(text || '');
  if (!value.startsWith('/')) return null;
  if (value.includes('\n') || /\s/.test(value.slice(1))) return null;
  return value.slice(1).toLowerCase();
}

async function updateCommandAutocomplete(input, conversationId) {
  const targetInput = input || (typeof document !== 'undefined' ? document.getElementById('message-input') : null);
  const menu = typeof document !== 'undefined' ? document.getElementById('composer-command-menu') : null;
  if (!targetInput || !menu) return [];
  const query = phase5SlashQuery(targetInput.value);
  if (query === null) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
    return [];
  }
  const commands = await phase5FetchCommands(conversationId);
  const filtered = commands.filter(c => String(c.command || '').toLowerCase().startsWith(query));
  if (filtered.length === 0) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
    return [];
  }
  menu.innerHTML = filtered.slice(0, 8).map(c =>
    `<button type="button" class="command-menu-item" data-command="${String(c.command || '').replace(/[^a-z0-9_-]/gi, '')}"><span class="command-name">/${String(c.command || '').replace(/[^a-z0-9_-]/gi, '')}</span><span class="command-desc">${String(c.description || '').replace(/[<>&]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch]))}</span></button>`
  ).join('');
  menu.classList.remove('hidden');
  menu.querySelectorAll('.command-menu-item').forEach(btn => {
    btn.addEventListener('click', () => applySlashCommandSuggestion(targetInput, btn.getAttribute('data-command')));
  });
  return filtered;
}

function applySlashCommandSuggestion(input, command) {
  const target = input || (typeof document !== 'undefined' ? document.getElementById('message-input') : null);
  const menu = typeof document !== 'undefined' ? document.getElementById('composer-command-menu') : null;
  if (!target || !command) return '';
  const clean = String(command).replace(/^\//, '');
  target.value = `/${clean} `;
  if (target.focus) target.focus();
  if (menu) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
  }
  return target.value;
}

function toggleSilentSend() {
  phase5State.silentSend = !phase5State.silentSend;
  const btn = typeof document !== 'undefined' ? document.getElementById('btn-silent-message') : null;
  if (btn) {
    btn.classList.toggle('active', phase5State.silentSend);
    btn.setAttribute('aria-checked', phase5State.silentSend ? 'true' : 'false');
    btn.setAttribute('title', phase5State.silentSend ? 'Envío silencioso activado' : 'Enviar sin notificación');
  }
  if (typeof updateComposerToolsIndicator === 'function') {
    updateComposerToolsIndicator();
  }
  return phase5State.silentSend;
}

async function createGroupFlow({ accountId, title, description, participantRemoteIds }) {
  if (!window.conduitAPI || typeof window.conduitAPI.createGroup !== 'function') return null;
  const res = await window.conduitAPI.createGroup(accountId || '', title || '', description || '', participantRemoteIds || []);
  if (typeof loadConversations === 'function') { try { await loadConversations(); } catch (_) {} }
  return res;
}

async function updateGroupInfoFlow(conversationId, info) {
  const data = info || {};
  if (!window.conduitAPI || typeof window.conduitAPI.updateGroupInfo !== 'function') return null;
  const setTitle = data.setTitle !== undefined ? !!data.setTitle : data.title !== undefined;
  const setDescription = data.setDescription !== undefined ? !!data.setDescription : data.description !== undefined;
  const res = await window.conduitAPI.updateGroupInfo(conversationId, data.title || '', data.description || '', data.avatarPath || '', setTitle, setDescription);
  if (typeof showNotice === 'function' && res && res.success) showNotice('Grupo actualizado', 'success');
  return res;
}

async function manageInviteLinkFlow(conversationId, action, link, accountId) {
  if (!window.conduitAPI || typeof window.conduitAPI.manageInviteLink !== 'function') return null;
  const res = await window.conduitAPI.manageInviteLink(conversationId || '', action || 'get', link || '', accountId || '');
  if (res && res.link && typeof showNotice === 'function') showNotice(`Enlace de invitación: ${res.link}`, 'info');
  return res;
}

async function moderateGroupMemberFlow(conversationId, remoteId, action, durationSeconds) {
  if (!window.conduitAPI || typeof window.conduitAPI.manageGroupMember !== 'function') return null;
  const res = await window.conduitAPI.manageGroupMember(conversationId, remoteId, action, Number(durationSeconds) || 0);
  if (res && res.success && typeof showNotice === 'function') showNotice(`Acción aplicada: ${action}`, 'success');
  return res;
}

function renderForumTopicsHTML(topics) {
  const list = Array.isArray(topics) ? topics : [];
  if (list.length === 0) return '<div class="forum-topics-empty">Sin temas de foro</div>';
  return list.map(t => `<button type="button" class="forum-topic-item${t.closed ? ' is-closed' : ''}${t.pinned ? ' is-pinned' : ''}" data-topic-id="${String(t.id || '').replace(/"/g, '&quot;')}"><span class="forum-topic-title">${String(t.title || '').replace(/[<>&]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch]))}</span>${t.icon_emoji ? `<span class="forum-topic-icon">${String(t.icon_emoji).replace(/[<>&]/g, '')}</span>` : ''}${t.closed ? '<span class="forum-topic-badge">Cerrado</span>' : ''}</button>`).join('');
}

async function loadForumTopics(conversationId, refresh) {
  if (!window.conduitAPI || typeof window.conduitAPI.listForumTopics !== 'function') return [];
  const res = await window.conduitAPI.listForumTopics(conversationId, !!refresh);
  const topics = (res && Array.isArray(res.topics)) ? res.topics : [];
  phase5State.forumTopics = topics;
  const panel = typeof document !== 'undefined' ? document.getElementById('forum-topics-panel') : null;
  if (panel) panel.innerHTML = renderForumTopicsHTML(topics);
  return topics;
}

async function manageForumTopicFlow(conversationId, action, topicId, title, iconEmoji, pinned, hidden) {
  if (!window.conduitAPI || typeof window.conduitAPI.manageForumTopic !== 'function') return null;
  const res = await window.conduitAPI.manageForumTopic(conversationId, action, topicId || '', title || '', iconEmoji || '', !!pinned, !!hidden);
  if (res && Array.isArray(res.topics)) {
    phase5State.forumTopics = res.topics;
    const panel = typeof document !== 'undefined' ? document.getElementById('forum-topics-panel') : null;
    if (panel) panel.innerHTML = renderForumTopicsHTML(res.topics);
  }
  return res;
}

async function loadPostComments(conversationId, messageId, limit, offset) {
  if (!window.conduitAPI || typeof window.conduitAPI.getPostComments !== 'function') return [];
  const res = await window.conduitAPI.getPostComments(conversationId, messageId, Number(limit) || 50, Number(offset) || 0);
  const comments = (res && Array.isArray(res.comments)) ? res.comments : [];
  phase5State.lastComments = comments;
  const panel = typeof document !== 'undefined' ? document.getElementById('post-comments-panel') : null;
  if (panel) {
    panel.innerHTML = comments.map(c => `<div class="post-comment"><span class="post-comment-body">${String(c.body || '').replace(/[<>&]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch]))}</span></div>`).join('');
  }
  return comments;
}

async function sendInteractiveFlow(conversationId, kind, body, options) {
  const opts = options || {};
  if (!window.conduitAPI || typeof window.conduitAPI.sendInteractiveMessage !== 'function') return null;
  const res = await window.conduitAPI.sendInteractiveMessage(
    conversationId, kind || 'buttons', body || '', opts.title || '', opts.footer || '',
    opts.buttons || [], opts.sections || []
  );
  if (res && res.message) {
    try {
      if (typeof state !== 'undefined' && state.messageCache && state.messageCache.has(conversationId)) {
        const cached = state.messageCache.get(conversationId);
        if (cached && Array.isArray(cached.messages) && !cached.messages.some(m => m.id === res.message.id)) {
          cached.messages.push(res.message);
        }
      }
      if (conversationId === phase5ActiveConversationId() && typeof appendMessageBubble === 'function') {
        appendMessageBubble(res.message);
      }
    } catch (_) {}
  }
  return res;
}

async function scheduleMessageFromComposer(conversationId, body, minutesFromNow, replyToMessageId) {
  if (!window.conduitAPI || typeof window.conduitAPI.sendScheduledMessage !== 'function') return null;
  const minutes = Number(minutesFromNow);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('Los minutos deben ser un número mayor a 0');
  const scheduleAt = Math.floor(Date.now() / 1000) + Math.round(minutes * 60);
  const scheduled = await window.conduitAPI.sendScheduledMessage(conversationId, body || '', replyToMessageId || '', scheduleAt, phase5State.silentSend);
  if (scheduled && typeof showNotice === 'function') {
    showNotice(`Mensaje programado para ${new Date(scheduled.schedule_at_unix * 1000).toLocaleString()}`, 'success');
  }
  return scheduled;
}

async function listScheduledMessages(conversationId) {
  if (!window.conduitAPI || typeof window.conduitAPI.listScheduledMessages !== 'function') return [];
  const res = await window.conduitAPI.listScheduledMessages(conversationId || '');
  const messages = (res && Array.isArray(res.messages)) ? res.messages : [];
  phase5State.scheduled = messages;
  return messages;
}

async function cancelScheduledMessage(id) {
  if (!window.conduitAPI || typeof window.conduitAPI.cancelScheduledMessage !== 'function') return false;
  const res = await window.conduitAPI.cancelScheduledMessage(id);
  return !!(res && res.success);
}

async function blockActiveContact(blocked) {
  const convId = phase5ActiveConversationId();
  if (!window.conduitAPI || typeof window.conduitAPI.blockContact !== 'function') return null;
  const res = await window.conduitAPI.blockContact(convId, '', !!blocked);
  if (res && res.success && typeof showNotice === 'function') {
    showNotice(blocked ? 'Contacto bloqueado' : 'Contacto desbloqueado', 'success');
  }
  return res;
}

async function saveOwnProfileFlow(accountId, fields) {
  const f = fields || {};
  if (!window.conduitAPI || typeof window.conduitAPI.updateOwnProfile !== 'function') return null;
  return window.conduitAPI.updateOwnProfile(
    accountId || '', f.displayName || '', f.bio || '', f.avatarPath || '',
    f.setDisplayName !== undefined ? !!f.setDisplayName : f.displayName !== undefined,
    f.setBio !== undefined ? !!f.setBio : f.bio !== undefined
  );
}

function handleAuthStepRequiredEvent(step) {
  if (!step || !step.step_id) return null;
  phase5State.authStep = {
    account_id: step.account_id || '',
    step_id: step.step_id,
    step_kind: step.step_kind || '',
    message: step.message || '',
  };
  const modal = typeof document !== 'undefined' ? document.getElementById('auth-step-modal') : null;
  const text = typeof document !== 'undefined' ? document.getElementById('auth-step-message') : null;
  if (text) text.textContent = phase5State.authStep.message || 'Ingresá el código de verificación';
  if (modal) modal.classList.remove('hidden');
  if (typeof showNotice === 'function' && phase5State.authStep.message) showNotice(phase5State.authStep.message, 'info');
  return phase5State.authStep;
}

async function submitActiveAuthStep(value) {
  const step = phase5State.authStep;
  if (!step || !window.conduitAPI || typeof window.conduitAPI.submitAuthStep !== 'function') return null;
  const res = await window.conduitAPI.submitAuthStep(step.account_id, step.step_id, value || '');
  if (res && res.success) {
    phase5State.authStep = null;
    const modal = typeof document !== 'undefined' ? document.getElementById('auth-step-modal') : null;
    if (modal) modal.classList.add('hidden');
    if (typeof showNotice === 'function') showNotice(res.message || 'Paso enviado', 'success');
  } else if (res && res.error_message && typeof showNotice === 'function') {
    showNotice(res.error_message, 'error');
  }
  return res;
}

function handleGroupUpdatedEvent(event) {
  if (!event) return false;
  try {
    if (typeof state !== 'undefined' && Array.isArray(state.conversations) && state.conversations.length) {
      const conv = state.conversations.find(c => c.id === event.conversation_id);
      if (conv) {
        if (event.title) conv.title = event.title;
        if (event.description !== undefined) conv.description = event.description;
        if (event.avatar_url) conv.avatar_url = event.avatar_url;
        if (typeof renderConversations === 'function') renderConversations();
      }
    }
  } catch (_) {}
  return true;
}

function wirePhase5UI() {
  if (typeof document === 'undefined') return;
  const silentBtn = document.getElementById('btn-silent-message');
  if (silentBtn && !silentBtn.dataset.phase5Wired) {
    silentBtn.dataset.phase5Wired = '1';
    silentBtn.addEventListener('click', () => toggleSilentSend());
  }
  const scheduleBtn = document.getElementById('btn-schedule-message');
  if (scheduleBtn && !scheduleBtn.dataset.phase5Wired) {
    scheduleBtn.dataset.phase5Wired = '1';
    scheduleBtn.addEventListener('click', async () => {
      const input = document.getElementById('message-input');
      const body = input ? input.value.trim() : '';
      if (!body) return;
      const minutes = typeof window.prompt === 'function' ? window.prompt('¿En cuántos minutos enviar el mensaje?', '5') : '5';
      if (!minutes) return;
      try {
        await scheduleMessageFromComposer(phase5ActiveConversationId(), body, Number(minutes), '');
        if (input) input.value = '';
      } catch (err) {
        if (typeof showNotice === 'function') showNotice(err.message || String(err), 'error');
      }
    });
  }
  const interactiveBtn = document.getElementById('btn-interactive-message');
  if (interactiveBtn && !interactiveBtn.dataset.phase5Wired) {
    interactiveBtn.dataset.phase5Wired = '1';
    interactiveBtn.addEventListener('click', async () => {
      const body = typeof window.prompt === 'function' ? window.prompt('Texto del mensaje interactivo', '') : '';
      if (!body) return;
      const rawButtons = typeof window.prompt === 'function' ? window.prompt('Botones: id:texto separados por coma', 'si:Sí,no:No') : '';
      if (!rawButtons) return;
      const buttons = rawButtons.split(',').map(part => {
        const [id, ...rest] = part.trim().split(':');
        return { id: id.trim(), text: rest.join(':').trim() || id.trim() };
      }).filter(b => b.id);
      await sendInteractiveFlow(phase5ActiveConversationId(), 'buttons', body, { buttons });
    });
  }
  const input = document.getElementById('message-input');
  if (input && !input.dataset.phase5CommandsWired) {
    input.dataset.phase5CommandsWired = '1';
    input.addEventListener('input', () => { updateCommandAutocomplete(input); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        const menu = document.getElementById('composer-command-menu');
        const first = menu && menu.querySelector('.command-menu-item');
        if (first && !menu.classList.contains('hidden')) {
          e.preventDefault();
          applySlashCommandSuggestion(input, first.getAttribute('data-command'));
        }
      }
    });
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('DOMContentLoaded', () => { wirePhase5UI(); });
}
