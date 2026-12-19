// Módulo ES/UMD inicial de la GUI (Fase 3): lógica pura de organización de chats
// (filtros rápidos, carpetas y navegación por atajos). Se carga antes de app.js
// y expone sus funciones en globalThis.ConduitChatOrg para conservar el harness
// sin bundler.
(function initChatOrganization(root) {
  function parseFolderFilter(folder) {
    if (!folder || !folder.filter_json) return {};
    try { return JSON.parse(folder.filter_json); } catch (_) { return {}; }
  }

  function conversationMatchesFolder(conv, folder) {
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

  function applyQuickFiltersAndFolder(conversationsList, quickFilter, activeFolderId, folders) {
    let out = conversationsList;
    if (quickFilter === 'unread') {
      out = out.filter(c => (c.unread_count || 0) > 0 || c.unread_marked);
    } else if (quickFilter === 'pinned') {
      out = out.filter(c => c.pinned);
    } else if (quickFilter === 'archived') {
      out = out.filter(c => c.archived);
    } else {
      out = out.filter(c => !c.archived);
    }
    if (activeFolderId) {
      const folder = (folders || []).find(f => f.id === activeFolderId);
      if (folder) out = out.filter(c => conversationMatchesFolder(c, folder));
    }
    return out;
  }

  function isConversationMuted(conv) {
    const until = Number((conv && conv.muted_until_unix) || 0);
    if (until === 0) return false;
    if (until < 0) return true;
    return until * 1000 > Date.now();
  }

  function nextShortcutIndex(length, currentIndex, delta) {
    if (length <= 0) return -1;
    if (currentIndex < 0) return 0;
    return (currentIndex + delta + length) % length;
  }

  root.ConduitChatOrg = {
    parseFolderFilter,
    conversationMatchesFolder,
    applyQuickFiltersAndFolder,
    isConversationMuted,
    nextShortcutIndex,
  };
})(typeof window !== 'undefined' ? window : globalThis);
