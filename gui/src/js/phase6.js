// Fase 6 — ecosistema extendido: llamadas, eventos de grupo/RSVP, estados/historias
// en vista separada, canales/newsletters, comunidades y evaluación segura de Mini Apps.

const PHASE6_MINI_APP_SANDBOX = 'allow-scripts allow-forms';

const phase6State = {
  statuses: [],
  miniAppUrl: '',
};

function phase6EscapeHTML(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[<>&"']/g, ch => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function formatCallDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s} s`;
}

function renderCallEventHTML(msg) {
  const data = msg || {};
  const state = String(data.call_event_state || '').toLowerCase();
  const summary = data.call_event_summary || data.body || 'Llamada';
  const icon = state === 'missed' ? 'fa-phone-slash' : (data.call_event_video ? 'fa-video' : 'fa-phone');
  const cls = state === 'missed' ? 'call-event-card is-missed' : 'call-event-card';
  return `<div class="${cls}" data-call-state="${phase6EscapeHTML(state)}"><span class="call-event-icon"><i class="fa-solid ${icon}"></i></span><span class="call-event-summary">${phase6EscapeHTML(summary)}</span></div>`;
}

function formatEventDate(startAtUnix) {
  const ts = Number(startAtUnix) || 0;
  if (ts <= 0) return '';
  try {
    return new Date(ts * 1000).toLocaleString();
  } catch (_) {
    return '';
  }
}

function renderEventCardHTML(msg) {
  const event = (msg && msg.event) || {};
  const name = event.name || (msg && msg.body) || 'Evento';
  const date = formatEventDate(event.start_at_unix);
  const location = event.location_name || '';
  const description = event.description || '';
  const canceled = !!event.is_canceled;
  const rsvp = event.rsvp_response || '';
  const buttons = [
    { value: 'going', label: 'Voy' },
    { value: 'not_going', label: 'No voy' },
    { value: 'maybe', label: 'Quizás' },
  ].map(opt => {
    const active = rsvp === opt.value ? ' is-active' : '';
    return `<button type="button" class="event-rsvp-btn${active}" data-rsvp-response="${opt.value}" data-message-id="${phase6EscapeHTML(msg && msg.id)}" onclick="handleEventRsvpClick(this)">${opt.label}</button>`;
  }).join('');
  return `<div class="event-card${canceled ? ' is-canceled' : ''}" data-event-id="${phase6EscapeHTML(event.id || '')}">` +
    `<div class="event-card-title"><i class="fa-solid fa-calendar-day"></i> ${phase6EscapeHTML(name)}${canceled ? ' <span class="event-canceled-badge">Cancelado</span>' : ''}</div>` +
    (date ? `<div class="event-card-date">${phase6EscapeHTML(date)}</div>` : '') +
    (location ? `<div class="event-card-location"><i class="fa-solid fa-location-dot"></i> ${phase6EscapeHTML(location)}</div>` : '') +
    (description ? `<div class="event-card-description">${phase6EscapeHTML(description)}</div>` : '') +
    `<div class="event-card-rsvp">${buttons}</div></div>`;
}

async function sendEventRsvpFlow(conversationId, messageId, response) {
  if (!window.conduitAPI || typeof window.conduitAPI.sendEventRsvp !== 'function') return null;
  const res = await window.conduitAPI.sendEventRsvp(conversationId || '', messageId || '', response || '');
  if (res && res.success) {
    try {
      if (typeof state !== 'undefined' && state.messageCache && state.messageCache.has(conversationId)) {
        const cached = state.messageCache.get(conversationId);
        if (cached && Array.isArray(cached.messages)) {
          const target = cached.messages.find(m => m.id === messageId);
          if (target) {
            target.event = target.event || {};
            target.event.rsvp_response = response;
          }
        }
      }
    } catch (_) {}
    if (typeof showNotice === 'function') showNotice('Respuesta al evento enviada', 'success');
  } else if (res && res.error_message && typeof showNotice === 'function') {
    showNotice(res.error_message, 'error');
  }
  return res;
}

function handleEventRsvpClick(button) {
  if (!button || typeof button.getAttribute !== 'function') return null;
  const messageId = button.getAttribute('data-message-id') || '';
  const response = button.getAttribute('data-rsvp-response') || '';
  const convId = (function () {
    try { return (typeof state !== 'undefined' && state.activeConversationId) || ''; } catch (_) { return ''; }
  })();
  return sendEventRsvpFlow(convId, messageId, response);
}

function sanitizeCssColor(value) {
  const raw = String(value || '').trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(raw)) return raw;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(raw)) return raw;
  return '';
}

function renderStatusesHTML(statuses) {
  const list = Array.isArray(statuses) ? statuses : [];
  if (list.length === 0) return '<div class="stories-empty">No hay estados recientes</div>';
  return list.map(st => {
    const media = st.content_type === 'image' ? '<span class="story-media-badge">Foto</span>'
      : st.content_type === 'video' ? '<span class="story-media-badge">Video</span>' : '';
    const safeBg = sanitizeCssColor(st.background_color);
    const bg = safeBg ? ` style="background:${safeBg}"` : '';
    return `<div class="story-card" data-status-id="${phase6EscapeHTML(st.id || '')}" data-provider="${phase6EscapeHTML(st.provider || '')}"${bg}>` +
      `<div class="story-header"><span class="story-sender">${phase6EscapeHTML(st.sender_name || '')}</span>${media}</div>` +
      `<div class="story-text">${phase6EscapeHTML(st.text || '')}</div>` +
      `<div class="story-meta">${phase6EscapeHTML(st.provider || '')}</div></div>`;
  }).join('');
}

async function loadStatuses(accountId) {
  if (!window.conduitAPI || typeof window.conduitAPI.listStatuses !== 'function') return [];
  const res = await window.conduitAPI.listStatuses(accountId || '');
  const statuses = (res && Array.isArray(res.statuses)) ? res.statuses : [];
  phase6State.statuses = statuses;
  const panel = typeof document !== 'undefined' ? document.getElementById('stories-panel') : null;
  if (panel) panel.innerHTML = renderStatusesHTML(statuses);
  return statuses;
}

// Valida una URL de Mini App de Telegram para abrirla en un iframe aislado.
function validateMiniAppURL(url) {
  const raw = String(url || '').trim();
  if (!raw) return { valid: false, reason: 'URL inválida' };
  if (/^(javascript|data|file):/i.test(raw)) return { valid: false, reason: 'Esquema no permitido' };
  let protocol = '';
  let host = '';
  let normalized = raw;
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(raw);
      protocol = parsed.protocol;
      host = parsed.hostname;
      if (parsed.username || parsed.password) return { valid: false, reason: 'La URL no puede incluir credenciales' };
      normalized = parsed.toString();
    } catch (_) {
      return { valid: false, reason: 'URL inválida' };
    }
  } else {
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i.exec(raw);
    if (!match) return { valid: false, reason: 'URL inválida' };
    protocol = match[1].toLowerCase() + ':';
    const authority = match[2];
    if (authority.includes('@')) return { valid: false, reason: 'La URL no puede incluir credenciales' };
    host = authority.replace(/^\[[^\]]+\]/, m => m).split(':')[0];
  }
  if (protocol !== 'https:') return { valid: false, reason: 'Solo se permiten Mini Apps por HTTPS' };
  if (!host) return { valid: false, reason: 'URL inválida' };
  return { valid: true, url: normalized, host };
}

function openMiniApp(url) {
  const check = validateMiniAppURL(url);
  if (!check.valid) return { opened: false, error: check.reason };
  phase6State.miniAppUrl = check.url;
  if (typeof document === 'undefined') return { opened: true, url: check.url, sandbox: PHASE6_MINI_APP_SANDBOX };
  let overlay = document.getElementById('mini-app-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'mini-app-overlay';
    overlay.className = 'mini-app-overlay';
    document.body.appendChild(overlay);
  }
  // sandbox sin allow-same-origin: origen opaco, sin acceso a cookies/storage/opener;
  // allow vacío + sandbox bloquean cámara/micrófono (subframe-media-guard sigue activo).
  overlay.innerHTML = '' +
    '<div class="mini-app-frame">' +
    '<div class="mini-app-header"><span class="mini-app-host">' + phase6EscapeHTML(check.host) + '</span>' +
    '<button type="button" class="mini-app-close" onclick="closeMiniApp()">&times;</button></div>' +
    '<iframe id="mini-app-iframe" title="Mini App" sandbox="' + PHASE6_MINI_APP_SANDBOX + '" allow="" referrerpolicy="no-referrer" src="' + phase6EscapeHTML(check.url) + '"></iframe>' +
    '</div>';
  overlay.classList.remove('hidden');
  return { opened: true, url: check.url, sandbox: PHASE6_MINI_APP_SANDBOX };
}

function closeMiniApp() {
  phase6State.miniAppUrl = '';
  if (typeof document === 'undefined') return;
  const overlay = document.getElementById('mini-app-overlay');
  if (!overlay) return;
  overlay.innerHTML = '';
  overlay.classList.add('hidden');
}

function conversationChannelBadge(conv) {
  if (!conv) return '';
  if (conv.is_newsletter || conv.channel_type === 'newsletter') return 'Canal';
  if (conv.parent_remote_id || conv.parent_channel_id || conv.channel_type === 'community') return 'Comunidad';
  if (conv.is_group || conv.channel_type === 'group') return (conv.parent_remote_id || conv.parent_channel_id) ? 'Comunidad' : 'Grupo';
  return '';
}

function communityLabel(conv) {
  if (!conv || !(conv.parent_remote_id || conv.parent_channel_id)) return '';
  const parentId = conv.parent_remote_id || conv.parent_channel_id;
  const name = conv.parent_name || parentId;
  return `En comunidad: ${name}`;
}

function renderCommunityHeaderHTML(conv) {
  const label = communityLabel(conv);
  if (!label) return '';
  return `<div class="community-header" data-parent-id="${phase6EscapeHTML(conv.parent_remote_id || conv.parent_channel_id)}"><i class="fa-solid fa-people-group"></i> ${phase6EscapeHTML(label)}</div>`;
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMiniApp();
  });
}
