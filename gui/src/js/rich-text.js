// Módulo de formato enriquecido de la GUI (Fase 4): renderiza entidades de
// texto (estilo Telegram) y un subconjunto seguro de Markdown sin HTML crudo.
(function initRichText(root) {
  function escapeHTML(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  var URL_REGEX = /https?:\/\/[^\s<>"']+/g;

  function isSafeHttpUrl(value) {
    return /^https?:\/\/[^\s<>"']+$/i.test(String(value || '').trim());
  }

  function stripTrailingUrlPunctuation(url) {
    var cleaned = url;
    while (/[.,;:!?)\]]$/.test(cleaned)) {
      if (cleaned.endsWith(')')) {
        var opens = (cleaned.match(/\(/g) || []).length;
        var closes = (cleaned.match(/\)/g) || []).length;
        if (opens >= closes) break;
      }
      cleaned = cleaned.slice(0, -1);
    }
    return cleaned;
  }

  function linkifyEscaped(text) {
    URL_REGEX.lastIndex = 0;
    var out = '';
    var last = 0;
    var match;
    while ((match = URL_REGEX.exec(text)) !== null) {
      if (match.index > last) out += escapeHTML(text.slice(last, match.index));
      var raw = match[0];
      var clean = stripTrailingUrlPunctuation(raw);
      var trailing = raw.slice(clean.length);
      var safe = escapeHTML(clean);
      out += '<a href="' + safe + '" class="msg-link" target="_blank" rel="noopener"' +
        ' data-external-url="' + safe + '">' + safe + '</a>' + escapeHTML(trailing);
      last = match.index + raw.length;
    }
    if (last < text.length) out += escapeHTML(text.slice(last));
    return out;
  }

  function wrapEntity(entity, inner) {
    var kind = String(entity.kind || '').toLowerCase();
    switch (kind) {
      case 'bold':
      case 'strong':
        return '<strong>' + inner + '</strong>';
      case 'italic':
      case 'em':
        return '<em>' + inner + '</em>';
      case 'underline':
        return '<u>' + inner + '</u>';
      case 'strike':
      case 'strikethrough':
      case 's':
        return '<s>' + inner + '</s>';
      case 'code':
        return '<code class="msg-code">' + inner + '</code>';
      case 'pre':
        return '<pre class="msg-pre">' + inner + '</pre>';
      case 'blockquote':
        return '<details class="msg-quote"><summary>Cita</summary><blockquote>' + inner + '</blockquote></details>';
      case 'spoiler':
        return '<span class="msg-spoiler" title="Clic para revelar" onclick="this.classList.toggle(\'revealed\')">' + inner + '</span>';
      case 'text_link': {
        if (!isSafeHttpUrl(entity.url)) return inner;
        var href = escapeHTML(String(entity.url).trim());
        return '<a href="' + href + '" class="msg-link" target="_blank" rel="noopener" data-external-url="' + href + '">' + inner + '</a>';
      }
      case 'url': {
        if (!isSafeHttpUrl(entity.url)) return inner;
        var url = escapeHTML(String(entity.url).trim());
        return '<a href="' + url + '" class="msg-link" target="_blank" rel="noopener" data-external-url="' + url + '">' + inner + '</a>';
      }
      case 'mention':
      case 'text_mention':
      case 'hashtag':
      case 'cashtag':
        return '<span class="msg-mention">' + inner + '</span>';
      default:
        return inner;
    }
  }

  // Las entidades usan offsets/largos UTF-16 sobre el texto original.
  function renderEntities(text, entities) {
    var source = String(text || '');
    var clean = (Array.isArray(entities) ? entities : [])
      .filter(function (e) {
        return e && Number(e.length) > 0 && Number(e.offset) >= 0 &&
          Number(e.offset) + Number(e.length) <= source.length;
      })
      .map(function (e) {
        return Object.assign({}, e, { offset: Number(e.offset), length: Number(e.length) });
      })
      .sort(function (a, b) { return a.offset - b.offset || b.length - a.length; });

    function renderRange(start, end, list) {
      var html = '';
      var cursor = start;
      var i = 0;
      while (i < list.length) {
        var e = list[i];
        if (e.offset < cursor) { i++; continue; }
        if (e.offset >= end) break;
        if (e.offset > cursor) html += linkifyEscaped(source.slice(cursor, e.offset));
        var eEnd = Math.min(e.offset + e.length, end);
        var nested = [];
        var j = i + 1;
        while (j < list.length && list[j].offset < eEnd) { nested.push(list[j]); j++; }
        var inner = renderRange(e.offset, eEnd, nested);
        html += wrapEntity(e, inner);
        cursor = eEnd;
        i = j;
      }
      if (cursor < end) html += linkifyEscaped(source.slice(cursor, end));
      return html;
    }

    return renderRange(0, source.length, clean);
  }

  // Parser inline de Markdown seguro (sin HTML crudo): enlaces, código, negrita,
  // cursiva, tachado, subrayado, spoiler y menciones.
  function renderInline(text) {
    var out = '';
    var index = 0;
    var patterns = [
      { re: /`([^`\n]+)`/, render: function (m) { return '<code class="msg-code">' + escapeHTML(m[1]) + '</code>'; } },
      { re: /\*\*([^*\n]+)\*\*/, render: function (m) { return '<strong>' + renderInline(m[1]) + '</strong>'; } },
      { re: /__([^_\n]+)__/, render: function (m) { return '<u>' + renderInline(m[1]) + '</u>'; } },
      { re: /~~([^~\n]+)~~/, render: function (m) { return '<s>' + renderInline(m[1]) + '</s>'; } },
      { re: /\|\|([^|\n]+)\|\|/, render: function (m) { return '<span class="msg-spoiler" title="Clic para revelar" onclick="this.classList.toggle(\'revealed\')">' + renderInline(m[1]) + '</span>'; } },
      { re: /\*([^*\n]+)\*/, render: function (m) { return '<em>' + renderInline(m[1]) + '</em>'; } },
      { re: /_([^_\n]+)_/, render: function (m) { return '<em>' + renderInline(m[1]) + '</em>'; } },
      { re: /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/, render: function (m) {
        if (!isSafeHttpUrl(m[2])) return escapeHTML(m[1]);
        var mdHref = escapeHTML(m[2].trim());
        return '<a href="' + mdHref + '" class="msg-link" target="_blank" rel="noopener" data-external-url="' + mdHref + '">' + escapeHTML(m[1]) + '</a>';
      } },
    ];
    while (index < text.length) {
      var best = null;
      var bestStart = -1;
      var bestEnd = -1;
      for (var p = 0; p < patterns.length; p++) {
        var slice = text.slice(index);
        var m = patterns[p].re.exec(slice);
        if (m && (bestStart === -1 || m.index < bestStart)) {
          best = { pattern: patterns[p], match: m };
          bestStart = m.index;
          bestEnd = m.index + m[0].length;
        }
      }
      // URLs y menciones fuera de los patrones.
      var rest = text.slice(index);
      var urlMatch = /https?:\/\/[^\s<>"']+/.exec(rest);
      if (urlMatch && (bestStart === -1 || urlMatch.index < bestStart)) {
        best = { url: urlMatch };
        bestStart = urlMatch.index;
        bestEnd = urlMatch.index + urlMatch[0].length;
      }
      var mentionMatch = /(^|[\s(])@[A-Za-z0-9_.-]{2,}/.exec(rest);
      if (mentionMatch && (bestStart === -1 || mentionMatch.index < bestStart)) {
        best = { mention: mentionMatch };
        bestStart = mentionMatch.index;
        bestEnd = mentionMatch.index + mentionMatch[0].length;
      }
      if (!best) {
        out += escapeHTML(text.slice(index));
        break;
      }
      if (bestStart > 0) out += escapeHTML(text.slice(index, index + bestStart));
      if (best.pattern) {
        out += best.pattern.render(best.match);
      } else if (best.url) {
        var raw = best.url[0];
        var clean = stripTrailingUrlPunctuation(raw);
        var trailing = raw.slice(clean.length);
        var safe = escapeHTML(clean);
        out += '<a href="' + safe + '" class="msg-link" target="_blank" rel="noopener" data-external-url="' + safe + '">' + safe + '</a>' + escapeHTML(trailing);
      } else if (best.mention) {
        var token = best.mention[0];
        var lead = token.match(/^[\s(]/) ? token[0] : '';
        var mention = lead ? token.slice(1) : token;
        out += escapeHTML(lead) + '<span class="msg-mention">' + escapeHTML(mention) + '</span>';
      }
      index += bestEnd;
    }
    return out;
  }

  // Markdown por bloques (código ``` y citas >) con render inline adentro.
  function renderMarkdown(text) {
    var source = String(text || '');
    if (!source) return '';
    var lines = source.split(/\r?\n/);
    var html = '';
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (/^\s*```/.test(line)) {
        var block = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          block.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        html += '<pre class="msg-pre"><code>' + escapeHTML(block.join('\n')) + '</code></pre>';
        continue;
      }
      if (/^\s*&gt;\s?/.test(line) || /^\s*>\s?/.test(line)) {
        var quoted = [];
        while (i < lines.length && (/^\s*>\s?/.test(lines[i]) || /^\s*&gt;\s?/.test(lines[i]))) {
          quoted.push(lines[i].replace(/^\s*&gt;\s?|^\s*>\s?/, ''));
          i++;
        }
        html += '<details class="msg-quote"><summary>Cita</summary><blockquote>' + renderInline(quoted.join('\n')) + '</blockquote></details>';
        continue;
      }
      var paragraph = [];
      while (i < lines.length && !/^\s*```/.test(lines[i]) && !/^\s*>\s?/.test(lines[i]) && !/^\s*&gt;\s?/.test(lines[i])) {
        paragraph.push(lines[i]);
        i++;
      }
      html += renderInline(paragraph.join('\n'));
    }
    return html;
  }

  function renderBody(text, entities, enableMarkdown) {
    if (Array.isArray(entities) && entities.length > 0) {
      return renderEntities(text, entities);
    }
    if (enableMarkdown) {
      return renderMarkdown(text);
    }
    return linkifyEscaped(String(text || ''));
  }

  root.ConduitRichText = {
    escapeHTML: escapeHTML,
    isSafeHttpUrl: isSafeHttpUrl,
    linkify: linkifyEscaped,
    renderEntities: renderEntities,
    renderMarkdown: renderMarkdown,
    renderBody: renderBody,
  };
})(typeof window !== 'undefined' ? window : globalThis);
