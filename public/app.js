// Hermes Mobile — Cowork-style PWA client over Hermes /api/ws + REST

const $ = (id) => document.getElementById(id);

const state = {
  ws: null,
  connected: false,
  rpcId: 1,
  pendingRpc: new Map(),

  projects: [],
  activeProject: null, // { id, name, primary_path }
  expandedProjectId: null,
  projectSessions: new Map(), // projectId -> [{ id, title, preview, message_count, source, last_active }]
  starred: {}, // session_id -> timestamp
  sessions: [],
  activeSessionId: null,     // runtime session_id
  activeStoredId: null,      // stored_session_id
  sessionHasTurns: false,

  pendingAttachments: [],    // [{ id, file, name, size, kind: 'image'|'file', previewUrl }]
  shakeEnabled: false,

  providers: [],             // [{ slug, name, models: [...] }]
  selectedProviderTab: 'all',
  currentProvider: 'venice',
  currentModel: 'grok-4-6',

  streaming: false,
  streamSessionId: null,
  streamTurnId: null,
  streamMsgEl: null,
  streamBuffer: '',
  streamTools: new Map(),
  streamRenderRaf: null,
  resumeReqSeq: 0,
  sessionGen: 0,
  serverRequests: [],

  // Desktop-parity busy handling: sends during a live turn queue here; each can be steered in.
  queue: [],                 // [{ id, text, attachments, steering?: boolean }]
  stopRequested: false,      // Stop pauses auto-drain of the queue
  steeredThisTurn: false,
  bgSessions: new Map(),     // runtime sid -> { storedId, closeTimer, done? } — turns left running on the host
  lastBgStoredIds: new Set(), // storedIds that were running in bgSessions before WS disconnect
  seen: {},                  // storedId -> last_active (s) when this phone last looked at it
  favExtra: new Map(),       // favorited sessions that fell outside the recent listing
  lastSearchQuery: '',

  voiceReadAloud: localStorage.getItem('hm_voice_read_aloud') === '1',
  audioPlayer: null,
  audioReqSeq: 0,
  mediaRecorder: null,
  mediaStarting: false,
  mediaChunks: [],
  recordingCancelled: false,
  blobUrls: new Set(),

  mcpServers: [],
  reconnectAttempts: 0,
  reconnectTimer: null,
};

// ── Toast & Helpers ───────────────────────────────────────────────────
let toastTimer = null;
function showToast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Obsidian deep links ───────────────────────────────────────────────
// [[Note]], [[Note|label]], [[Note#Heading]] → obsidian://open?vault=…&file=…; the vault name comes from
// the server (/api/mobile/vault) and is cached so renders before it loads still produce links.
let obsidianVault = localStorage.getItem('hm_obsidian_vault') || 'tmattimore';
function setObsidianVault(name) {
  if (!name) return;
  obsidianVault = name;
  localStorage.setItem('hm_obsidian_vault', name);
}
function obsidianUrl(target) {
  const file = String(target || '').replace(/\.md$/i, '').trim();
  return `obsidian://open?vault=${encodeURIComponent(obsidianVault)}&file=${encodeURIComponent(file)}`;
}
// Called on HTML-escaped text: wikilink names can't contain [ ] | # so escaping doesn't affect them,
// but `&amp;` etc. must be decoded back before building the URL.
function unescapeHtml(s) {
  return String(s).replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}
const WIKILINK_RE = /\[\[([^\[\]|#\n]+)(?:#([^\[\]|\n]*))?(?:\|([^\[\]\n]+))?\]\]/g;
// Show "Market & Interview Signal Log" instead of a raw obsidian://open?vault=…&file=… URL.
function obsidianLabel(escUrl) {
  try {
    const u = new URL(unescapeHtml(escUrl));
    const file = u.searchParams.get('file') || u.searchParams.get('path') || '';
    const name = file.split('/').pop().replace(/\.md$/i, '');
    return name ? `📝 ${escapeHtml(name)}` : escUrl;
  } catch {
    return escUrl;
  }
}
function wikilinkHtml(escTarget, escHeading, escLabel) {
  const target = unescapeHtml(escTarget).trim();
  // Label = alias, else the note name (last path segment of the *unescaped* target, re-escaped) —
  // splitting the escaped string on "/" would cut through entities like &lt;/script&gt;.
  const label = escLabel ? escLabel.trim() : escapeHtml(target.split('/').pop());
  const file = escHeading ? `${target}#${unescapeHtml(escHeading).trim()}` : target;
  return `<a class="obsidian-link" href="${escapeHtml(obsidianUrl(file))}">${label}</a>`;
}

function renderMarkdown(raw) {
  const src = String(raw || '');
  // Extract fenced code blocks first so inline/table rules don't touch them
  const blocks = [];
  let text = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000BLOCK${idx}\u0000`;
  });

  // Trailing punctuation usually belongs to the sentence, not the URL.
  const splitTrail = (url) => {
    let u = url, trail = '';
    for (;;) {
      const m = u.match(/(?:[.,;:!?'"*~]|&quot;|&gt;)$/);
      if (m) { trail = m[0] + trail; u = u.slice(0, -m[0].length); continue; }
      // Drop an unbalanced closing paren: "(see https://x.com/a)" → link stops before ")"
      if (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) {
        trail = ')' + trail; u = u.slice(0, -1); continue;
      }
      return [u, trail];
    }
  };

  // Format inline emphasis (bold/italic) — safe to run on link labels and normal prose.
  const formatEmphasis = (s) => s
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  // Replace markdown links `[label](href)` supporting balanced parentheses inside URLs (e.g. Wikipedia links)
  // and http:/https:/mailto:/tel: schemes, formatting emphasis inside labels.
  const replaceMarkdownLinks = (input, stashLink) => {
    let out = '';
    let i = 0;
    while (i < input.length) {
      const openBracket = input.indexOf('[', i);
      if (openBracket < 0) { out += input.slice(i); break; }
      const closeBracket = input.indexOf(']', openBracket + 1);
      if (closeBracket < 0 || input[closeBracket + 1] !== '(') {
        out += input.slice(i, openBracket + 1);
        i = openBracket + 1;
        continue;
      }
      const label = input.slice(openBracket + 1, closeBracket);
      if (label.includes('\n')) {
        out += input.slice(i, openBracket + 1);
        i = openBracket + 1;
        continue;
      }
      // Scan balanced parens for the URL
      let p = closeBracket + 2;
      let depth = 1;
      let valid = true;
      while (p < input.length && depth > 0) {
        const ch = input[p];
        if (ch === '\n' || /\s/.test(ch)) { valid = false; break; }
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (depth > 0) p++;
      }
      if (!valid || depth !== 0) {
        out += input.slice(i, openBracket + 1);
        i = openBracket + 1;
        continue;
      }
      const href = input.slice(closeBracket + 2, p);
      if (/^(?:https?:\/\/|mailto:|tel:|obsidian:\/\/)/i.test(href)) {
        out += input.slice(i, openBracket) + stashLink(href, formatEmphasis(label));
        i = p + 1;
      } else {
        out += input.slice(i, openBracket + 1);
        i = openBracket + 1;
      }
    }
    return out;
  };

  // Run inline markdown formatting on an already HTML-escaped fragment (line or table cell).
  const formatInline = (escaped) => {
    let s = escaped;
    const links = [];
    const codeSpans = [];
    const stashLink = (href, label) => {
      const idx = links.length;
      const isWeb = /^https?:\/\//i.test(href);
      const attrs = isWeb ? ' target="_blank" rel="noopener noreferrer"' : /^obsidian:/i.test(href) ? ' class="obsidian-link"' : '';
      links.push(`<a href="${href}"${attrs}>${label}</a>`);
      return `\u0000LINK${idx}\u0000`;
    };
    const stashRaw = (html) => {
      const idx = links.length;
      links.push(html);
      return `\u0000LINK${idx}\u0000`;
    };
    const stashCode = (html) => {
      const idx = codeSpans.length;
      codeSpans.push(html);
      return `\u0000CODE${idx}\u0000`;
    };

    // 0. Inline code that isn't a bare URL is literal: stash it first so wikilinks/links inside stay text.
    s = s.replace(/`([^`\n]+)`/g, (m, inner) => (
      /^(?:https?:\/\/|mailto:|tel:|obsidian:\/\/)[^\s`]+$/i.test(inner) ? m : stashCode(`<code>${inner}</code>`)
    ));
    // 0b. Obsidian [[wikilinks]] (before markdown links so the inner [..] isn't misread)
    s = s.replace(WIKILINK_RE, (_, t, h, l) => stashRaw(wikilinkHtml(t, h, l)));
    // 1. Markdown links [label](url) with balanced parens and emphasis in label
    s = replaceMarkdownLinks(s, stashLink);
    // 2. <https://…>, <mailto:…>, <tel:…>, <obsidian://…> autolinks (already HTML-escaped)
    s = s.replace(/&lt;((?:https?:\/\/|mailto:|tel:|obsidian:\/\/)[^\s]+?)&gt;/gi, (_, href) => stashLink(href, href));
    // 3. Inline code holding just a URL → clickable code link
    s = s.replace(/`([^`\n]+)`/g, (_, inner) => {
      if (/^(?:https?:\/\/|mailto:|tel:|obsidian:\/\/)[^\s`]+$/i.test(inner)) {
        return stashLink(inner, `<code>${inner}</code>`);
      }
      return stashCode(`<code>${inner}</code>`);
    });
    // 4. Bare URLs, www. hosts, mailto:, tel:, obsidian://
    s = s.replace(/(^|[\s(\[*_~|>]|&quot;)((?:https?:\/\/|www\.|mailto:|tel:|obsidian:\/\/)[^\s<\u0000]+)/gi, (_, pre, url) => {
      const [u, trail] = splitTrail(url);
      if (!u || /^(?:https?:\/\/|www\.|mailto:|tel:|obsidian:\/\/)$/i.test(u)) return pre + url;
      const href = /^www\./i.test(u) ? `https://${u}` : u;
      return pre + stashLink(href, /^obsidian:/i.test(u) ? obsidianLabel(u) : u) + trail;
    });
    // 5. Bold & italic
    s = formatEmphasis(s);
    // 6. Restore stashed inline code and links
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || '');
    s = s.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => links[Number(idx)] || '');
    return s;
  };

  // Escape HTML first; split tables BEFORE inline formatting so inline pipes/emphasis inside cells never cross <td> boundaries.
  text = escapeHtml(text);

  const lines = text.split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;
  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  // Split a GFM table row into cells respecting escaped pipes (\|) and pipes inside inline code spans (`a | b`).
  const splitCells = (l) => {
    let s = l.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === '`') {
        inCode = !inCode;
        cur += ch;
      } else if (!inCode && ch === '\\' && s[k + 1] === '|') {
        cur += '|';
        k++;
      } else if (!inCode && ch === '|') {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  // GFM table separator: optional outer pipes, >=1 dash per column, optional alignment colons (:---, :---:, ---:)
  const isTableSep = (l) => {
    const t = l.trim();
    if (!t.includes('|') || !t.includes('-')) return false;
    const cells = splitCells(t);
    if (cells.length === 0) return false;
    return cells.every((c) => /^:?-{1,}:?$/.test(c));
  };
  const parseAligns = (l) => splitCells(l).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
  const isOuterPipeRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const hasUnescapedPipe = (l) => {
    let inCode = false;
    for (let k = 0; k < l.length; k++) {
      if (l[k] === '`') inCode = !inCode;
      else if (!inCode && l[k] === '\\' && l[k + 1] === '|') k++;
      else if (!inCode && l[k] === '|') return true;
    }
    return false;
  };
  const isTableRow = (l, allowNoOuterPipes = false) => {
    if (!l || !l.trim() || /^\u0000BLOCK\d+\u0000$/.test(l.trim())) return false;
    return allowNoOuterPipes ? hasUnescapedPipe(l) : isOuterPipeRow(l);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hasGfmHeader = i + 1 < lines.length && isTableSep(lines[i + 1]) && isTableRow(line, true);
    const hasBarePipeRun = !hasGfmHeader && isOuterPipeRow(line) && i + 1 < lines.length && isOuterPipeRow(lines[i + 1]);
    if (hasGfmHeader || hasBarePipeRun) {
      closeLists();
      const aligns = hasGfmHeader ? parseAligns(lines[i + 1]) : [];
      const rows = [];
      let j = i;
      if (hasGfmHeader) { rows.push(splitCells(lines[i])); j = i + 2; }
      while (j < lines.length && (isTableRow(lines[j], hasGfmHeader) || (isTableSep(lines[j]) && !hasGfmHeader))) {
        if (!isTableSep(lines[j])) rows.push(splitCells(lines[j]));
        j++;
      }
      const cols = Math.max(...rows.map((r) => r.length));
      const cellRow = (r, tag) => `<tr>${Array.from({ length: cols }, (_, k) => {
        const align = aligns[k] ? ` style="text-align:${aligns[k]}"` : '';
        return `<${tag}${align}>${formatInline(r[k] ?? '')}</${tag}>`;
      }).join('')}</tr>`;
      const head = hasGfmHeader ? `<thead>${cellRow(rows[0], 'th')}</thead>` : '';
      const body = (hasGfmHeader ? rows.slice(1) : rows).map((r) => cellRow(r, 'td')).join('');
      out.push(`<div class="md-table-wrap"><table>${head}<tbody>${body}</tbody></table></div>`);
      i = j - 1;
      continue;
    }
    if (/^\u0000BLOCK\d+\u0000$/.test(line.trim())) {
      closeLists();
      out.push(line.trim());
    } else if (/^###\s+(.+)/.test(line)) {
      closeLists();
      out.push(`<h3>${formatInline(line.replace(/^###\s+/, ''))}</h3>`);
    } else if (/^##\s+(.+)/.test(line)) {
      closeLists();
      out.push(`<h2>${formatInline(line.replace(/^##\s+/, ''))}</h2>`);
    } else if (/^#\s+(.+)/.test(line)) {
      closeLists();
      out.push(`<h1>${formatInline(line.replace(/^#\s+/, ''))}</h1>`);
    } else if (/^&gt;\s?(.+)/.test(line)) {
      closeLists();
      out.push(`<blockquote>${formatInline(line.replace(/^&gt;\s?/, ''))}</blockquote>`);
    } else if (/^[-*]\s+(.+)/.test(line)) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${formatInline(line.replace(/^[-*]\s+/, ''))}</li>`);
    } else if (/^\d+\.\s+(.+)/.test(line)) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) {
        // Keep the author's numbering: items split by blank lines ("1.", blank, "2.") must not all restart at 1.
        const n = parseInt(line, 10);
        out.push(n > 1 ? `<ol start="${n}">` : '<ol>');
        inOl = true;
      }
      out.push(`<li>${formatInline(line.replace(/^\d+\.\s+/, ''))}</li>`);
    } else if (line.trim() === '') {
      closeLists();
    } else {
      closeLists();
      out.push(`<p>${formatInline(line)}</p>`);
    }
  }
  closeLists();

  return out.join('\n').replace(/\u0000BLOCK(\d+)\u0000/g, (_, idx) => blocks[Number(idx)] || '');
}

/** Escape HTML and linkify URLs (http/https/www/mailto/tel) for plain-text user messages. */
function linkifyPlainText(raw) {
  const escaped = escapeHtml(raw || '');
  const splitTrail = (url) => {
    let u = url, trail = '';
    for (;;) {
      const m = u.match(/(?:[.,;:!?'"*~]|&quot;|&gt;)$/);
      if (m) { trail = m[0] + trail; u = u.slice(0, -m[0].length); continue; }
      if (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) {
        trail = ')' + trail; u = u.slice(0, -1); continue;
      }
      return [u, trail];
    }
  };
  const withWiki = escaped.replace(WIKILINK_RE, (_, t, h, l) => wikilinkHtml(t, h, l));
  return withWiki.replace(/(^|[\s(\[*_~|>]|&quot;)((?:https?:\/\/|www\.|mailto:|tel:|obsidian:\/\/)[^\s<]+)/gi, (_, pre, url) => {
    const [u, trail] = splitTrail(url);
    if (!u || /^(?:https?:\/\/|www\.|mailto:|tel:|obsidian:\/\/)$/i.test(u)) return pre + url;
    const href = /^www\./i.test(u) ? `https://${u}` : u;
    const isWeb = /^https?:\/\//i.test(href);
    const isObs = /^obsidian:/i.test(href);
    const attrs = isWeb ? ' target="_blank" rel="noopener noreferrer"' : isObs ? ' class="obsidian-link"' : '';
    return `${pre}<a href="${href}"${attrs}>${isObs ? obsidianLabel(u) : u}</a>${trail}`;
  });
}

function isNearBottom(threshold = 90) {
  const sc = $('chat-scroll');
  return sc.scrollHeight - sc.scrollTop - sc.clientHeight <= threshold;
}

function scrollChatToBottom(force = false) {
  const sc = $('chat-scroll');
  if (force || isNearBottom()) {
    sc.scrollTop = sc.scrollHeight;
  }
}

function revokeAllBlobUrls() {
  for (const url of state.blobUrls) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  state.blobUrls.clear();
}

function resetStream(reason = '') {
  if (state.streamRenderRaf) {
    cancelAnimationFrame(state.streamRenderRaf);
    state.streamRenderRaf = null;
  }
  if (state.streamMsgEl) {
    state.streamMsgEl.querySelector('.thinking-line')?.classList.add('hidden');
    if (reason && !state.streamBuffer.trim()) {
      const bubble = state.streamMsgEl.querySelector('.msg-bubble');
      if (bubble) bubble.innerHTML = `<p style="color:var(--text-soft)">${escapeHtml(reason)}</p>`;
    }
  }
  state.streaming = false;
  state.streamSessionId = null;
  state.streamMsgEl = null;
  state.streamBuffer = '';
  state.streamTools.clear();
  updateSendButtons();
}

function clearServerRequests(sendDeny = false, sessionId = null) {
  let removed;
  if (sessionId) {
    // Only clear/deny requests belonging to the session being closed; preserve requests for other sessions.
    removed = [];
    const kept = [];
    for (const item of state.serverRequests) {
      const reqSid = item.msg?.params?.session_id || item.sessionId || null;
      if (reqSid === sessionId) removed.push(item);
      else kept.push(item);
    }
    state.serverRequests = kept;
  } else {
    removed = state.serverRequests.splice(0);
  }
  if (sendDeny) {
    for (const item of removed) {
      try {
        if (item.ws && item.ws.readyState === WebSocket.OPEN) {
          item.ws.send(JSON.stringify({ jsonrpc: '2.0', id: item.msg.id, result: { choice: 'deny' } }));
        }
      } catch {}
    }
  }
  if (state.serverRequests.length > 0) renderNextServerRequest();
  else $('action-banner')?.classList.add('hidden');
}

// ── JSON-RPC over WebSocket ───────────────────────────────────────────
function scheduleReconnect() {
  if (state.reconnectTimer) return;
  const attempt = state.reconnectAttempts++;
  const base = Math.min(15000, 1000 * Math.pow(1.6, attempt));
  const jitter = Math.random() * 400;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connectWS();
  }, base + jitter);
}

function connectWS() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/api/ws`;
  const ws = new WebSocket(url);
  state.ws = ws;

  setConnStatus('connecting');

  ws.addEventListener('open', async () => {
    if (state.ws !== ws) return;
    state.connected = true;
    state.reconnectAttempts = 0;
    setConnStatus('connected');
    try {
      await Promise.all([loadStars(), loadSeen(), loadProjects(), loadSessions(), loadModelOptions(false, true)]);
      renderSessionList();
      renderProjectLists();
      refreshChatStatus({ silent: true });
      loadInbox(inbox.view, { fromPoll: true });
      // Re-attach runtime session if we were viewing a stored session before disconnect.
      // The turn kept running on the host while we were away — repaint and follow it live.
      if (state.activeStoredId) {
        try {
          const res = await rpc('session.resume', { session_id: state.activeStoredId });
          state.activeSessionId = res.session_id;
          resetStream();
          if ((res.messages || []).length) renderHistory(res.messages);
          if (res.running) beginStreamBubble(res.session_id);
          else setTimeout(drainQueue, 0);
        } catch {
          state.activeSessionId = null;
        }
      }
      // Re-attach any background-running sessions so their spinners & completion toasts survive reconnects.
      const prevBgIds = [...state.lastBgStoredIds].filter((id) => id && id !== state.activeStoredId);
      state.lastBgStoredIds.clear();
      if (prevBgIds.length) {
        await Promise.all(prevBgIds.map(async (storedId) => {
          try {
            const res = await rpc('session.resume', { session_id: storedId, lazy: true, omit_messages: true });
            if (res?.session_id && res.running) {
              state.bgSessions.set(res.session_id, { storedId, closeTimer: null });
            } else if (res?.session_id && res.session_id !== state.activeSessionId) {
              rpc('session.close', { session_id: res.session_id }).catch(() => {});
            }
          } catch {}
        }));
        renderSessionList();
        renderProjectLists();
      }
    } catch (e) {
      console.error('init error', e);
      showToast('Failed to load Hermes state: ' + e.message, 3500);
    }
  });

  ws.addEventListener('message', (ev) => {
    if (state.ws !== ws) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.id !== undefined && state.pendingRpc.has(msg.id)) {
      const entry = state.pendingRpc.get(msg.id);
      state.pendingRpc.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method === 'event' && msg.params) {
      handleGatewayEvent(msg.params);
    } else if (msg.id !== undefined && msg.method) {
      // Server->client request (e.g. approval / clarify)
      handleServerRequest(msg, ws);
    } else if (msg.method === 'proxy.error') {
      showToast('Hermes backend error: ' + (msg.params?.message || 'disconnected'), 4000);
    }
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.connected = false;
    state.activeSessionId = null; // runtime sessions are bound to the socket
    setConnStatus('error');
    if (state.streaming) {
      resetStream('Reconnecting — the turn keeps running on your host…');
    }
    // Background runtimes were bound to this socket; remember their storedIds so reconnect can re-attach them.
    for (const bg of state.bgSessions.values()) {
      clearTimeout(bg.closeTimer);
      if (bg.storedId && !bg.done) state.lastBgStoredIds.add(bg.storedId);
    }
    state.bgSessions.clear();
    clearServerRequests(false);
    for (const entry of state.pendingRpc.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('WebSocket closed'));
    }
    state.pendingRpc.clear();
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    setConnStatus('error');
  });
}

function rpc(method, params = {}, timeoutMs = null) {
  const defaultTimeout =
    method === 'image.attach_bytes' || method === 'file.attach' ? 120000 :
    method === 'prompt.submit' ? 60000 : 30000;
  const ms = timeoutMs ?? defaultTimeout;
  return new Promise((resolve, reject) => {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to Hermes'));
      return;
    }
    const id = state.rpcId++;
    const timer = setTimeout(() => {
      if (state.pendingRpc.has(id)) {
        state.pendingRpc.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }
    }, ms);
    state.pendingRpc.set(id, { resolve, reject, timer });
    try {
      state.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    } catch (err) {
      clearTimeout(timer);
      state.pendingRpc.delete(id);
      reject(err);
    }
  });
}

function setConnStatus(status) {
  const dot = $('conn-dot');
  dot.className = 'status-dot' + (status === 'connected' ? ' connected' : status === 'error' ? ' error' : '');
  $('drawer-status').textContent =
    status === 'connected' ? 'Connected' :
    status === 'error' ? 'Reconnecting…' : 'Connecting…';
}

// ── Projects (/20-areas/) & Sessions ──────────────────────────────────
const NO_PROJECT = '__none__'; // localStorage marker: chats outside any project (host default cwd)

// Start a fresh chat that isn't tied to any project folder.
function selectNoProject(closeDrawer = true) {
  state.activeProject = null;
  localStorage.setItem('hm_project_id', NO_PROJECT);
  updateProjectUI();
  renderProjectLists();
  if (closeDrawer) closeOverlays();
  startNewChat();
  // Focus synchronously inside the user gesture so iOS Safari opens the keyboard.
  if (closeDrawer) $('prompt-input').focus();
}
async function loadProjects() {
  const res = await rpc('projects.list', {});
  const all = (res.projects || []).filter((p) => !p.archived);
  // Put /20-areas/ projects first, sorted alphabetically
  const areas = all.filter((p) => (p.primary_path || '').includes('/20-areas/'));
  const others = all.filter((p) => !(p.primary_path || '').includes('/20-areas/'));
  state.projects = [...areas.sort((a, b) => a.name.localeCompare(b.name)), ...others];

  const savedId = localStorage.getItem('hm_project_id');
  const picked = savedId === NO_PROJECT ? null : (
    state.projects.find((p) => p.id === savedId) ||
    state.projects.find((p) => p.id === res.active_id) ||
    areas[0] ||
    state.projects[0] ||
    null);

  if (!state.activeProject && picked) {
    state.activeProject = picked;
    state.expandedProjectId = picked.id;
  }
  updateProjectUI();
  renderProjectLists();
  if (state.activeProject) {
    loadProjectSessions(state.activeProject).catch(() => {});
  }
}

function setHomeMode(isHome) {
  $('app').classList.toggle('home-mode', isHome);
  $('empty-state').classList.toggle('hidden', !isHome);
}

function shortPath(p) {
  if (!p) return '';
  return String(p).replace(/^\/Users\/[^/]+\//, '~/');
}

function updateProjectUI() {
  const name = state.activeProject ? state.activeProject.name : 'No project';
  $('active-project-name').textContent = name;
  $('empty-title').textContent = state.activeProject ? name : 'Hermes';
  $('empty-subtitle').textContent = state.activeProject?.primary_path
    ? shortPath(state.activeProject.primary_path)
    : 'New chat outside any project';
  $('home-sessions-label').textContent = state.activeProject ? `Recent in ${name}` : 'Recent chats outside projects';
  $('prompt-input').placeholder = state.activeProject ? `Start a session in ${name}…` : 'Start a session…';
  renderHomeProjectSessions();
}

async function loadProjectSessions(proj) {
  if (!proj?.primary_path) return [];
  const url = `/api/sessions?limit=15&cwd_prefix=${encodeURIComponent(proj.primary_path)}`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const data = await res.json();
  const rows = (Array.isArray(data) ? data : (data.sessions || []))
    .filter((s) => !s.archived && !s.hidden);
  state.projectSessions.set(proj.id, rows);
  renderProjectLists();
  renderHomeProjectSessions();
  updateMenuBadge();
  return rows;
}

function formatRelTime(ts) {
  if (!ts) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const diffMin = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const h = Math.round(diffMin / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

async function loadStars() {
  try {
    const r = await fetch('/api/mobile/stars');
    if (r.ok) {
      const d = await r.json();
      state.starred = d.starred || {};
    }
  } catch {}
}

function isStarred(sid) {
  return Boolean(state.starred && state.starred[sid]);
}

function sortWithStars(rows) {
  return [...rows].sort((a, b) => {
    const sa = isStarred(a.id) ? 1 : 0;
    const sb = isStarred(b.id) ? 1 : 0;
    if (sa !== sb) return sb - sa;
    return 0;
  });
}

async function toggleStar(sid, ev) {
  if (ev) ev.stopPropagation();
  const next = !isStarred(sid);
  if (next) state.starred[sid] = Date.now();
  else delete state.starred[sid];
  renderHomeProjectSessions();
  renderProjectLists();
  renderSessionList();
  try {
    const r = await fetch('/api/mobile/stars', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sid, starred: next }),
    });
    if (r.ok) {
      const d = await r.json();
      state.starred = d.starred || state.starred;
    }
  } catch {}
}

function renderHomeProjectSessions() {
  const box = $('home-project-sessions');
  if (!box) return;
  box.innerHTML = '';
  const proj = state.activeProject;
  let rows;
  if (!proj) {
    // No project: show recent chats that live outside every project folder.
    rows = state.sessions.filter((s) => !projectForSession(s)).slice(0, 12);
    if (rows.length === 0) {
      box.innerHTML = '<div class="home-session-empty">No chats outside projects yet. Type above to start one.</div>';
      return;
    }
  } else {
    if (!state.projectSessions.has(proj.id)) {
      box.innerHTML = '<div class="home-session-empty">Loading sessions…</div>';
      return;
    }
    rows = sortWithStars(state.projectSessions.get(proj.id) || []);
  }
  if (rows.length === 0) {
    box.innerHTML = `<div class="home-session-empty">No recent sessions in ${escapeHtml(proj.name)} yet. Type above to start one.</div>`;
    return;
  }
  for (const s of rows.slice(0, 12)) {
    const card = document.createElement('div');
    card.className = 'home-session-card';
    const title = s.title || s.preview || s.id;
    const when = formatRelTime(s.last_active || s.started_at);
    const starred = isStarred(s.id);
    card.innerHTML = `
      <div class="nav-item-col" style="cursor:pointer">
        <div class="home-session-title">${escapeHtml(title)}</div>
        <div class="home-session-meta">${s.message_count || 0} msgs${when ? ' · ' + escapeHtml(when) : ''}${s.model ? ' · ' + escapeHtml(s.model) : ''}</div>
      </div>
      <button class="rename-btn" aria-label="Rename session" title="Rename">✎</button>
      <button class="star-btn${starred ? ' starred' : ''}" aria-label="${starred ? 'Unstar' : 'Star'}" title="${starred ? 'Unstar' : 'Star'}">${starred ? '★' : '☆'}</button>
    `;
    card.querySelector('.nav-item-col').addEventListener('click', () => {
      if (card.dataset.longPressed) { delete card.dataset.longPressed; return; }
      resumeSession(s.id);
    });
    attachLongPress(card.querySelector('.nav-item-col'), () => {
      markLongPressed(card);
      promptRename(s);
    });
    card.querySelector('.rename-btn').addEventListener('click', (e) => { e.stopPropagation(); promptRename(s); });
    card.querySelector('.star-btn').addEventListener('click', (e) => toggleStar(s.id, e));
    box.appendChild(card);
  }
}

function renderProjectLists() {
  const list = $('project-list');
  const chips = $('quick-projects');
  list.innerHTML = '';
  chips.innerHTML = '';

  // "No project" — start a chat outside any folder (host default working directory).
  const noProj = document.createElement('button');
  noProj.className = 'nav-item no-project-item' + (!state.activeProject ? ' active' : '');
  noProj.innerHTML = `
    <div class="nav-item-col">
      <div class="nav-item-title">+ New chat — no project</div>
      <div class="nav-item-sub">Not tied to a folder</div>
    </div>`;
  noProj.addEventListener('click', () => selectNoProject(true));
  list.appendChild(noProj);

  const noChip = document.createElement('button');
  noChip.className = 'quick-chip' + (!state.activeProject ? ' active' : '');
  noChip.textContent = 'No project';
  noChip.addEventListener('click', () => selectNoProject(false));
  chips.appendChild(noChip);

  for (const p of state.projects) {
    const isActive = state.activeProject?.id === p.id;
    const isExpanded = state.expandedProjectId === p.id;
    const isArea = (p.primary_path || '').includes('/20-areas/');

    const group = document.createElement('div');
    group.className = 'project-group' + (isExpanded ? ' expanded' : '');

    // Folder-level indicator: running / unread sessions inside this folder.
    const inFolder = new Map();
    for (const s of state.sessions) if (projectForSession(s)?.id === p.id) inFolder.set(s.id, s);
    for (const s of state.projectSessions.get(p.id) || []) inFolder.set(s.id, s);
    let folderUnread = 0, folderRunning = 0;
    for (const s of inFolder.values()) {
      if (isSessionRunning(s.id)) folderRunning++;
      else if (isSessionUnread(s)) folderUnread++;
    }
    const folderBadge = folderUnread
      ? `<span class="folder-badge" title="${folderUnread} with new responses">${folderUnread}</span>`
      : (folderRunning ? '<span class="sess-dot running" title="Working"></span>' : '');

    const btn = document.createElement('button');
    btn.className = 'nav-item' + (isActive ? ' active' : '');
    btn.innerHTML = `
      <div class="nav-item-col">
        <div class="nav-item-title">${escapeHtml(p.name)}</div>
        <div class="nav-item-sub">${escapeHtml(shortPath(p.primary_path || ''))}</div>
      </div>
      ${folderBadge}
      <span class="project-chevron">▸</span>
    `;
    btn.addEventListener('click', () => {
      if (state.expandedProjectId === p.id) {
        state.expandedProjectId = null;
        renderProjectLists();
      } else {
        state.expandedProjectId = p.id;
        selectProject(p, false);
        loadProjectSessions(p).catch(() => {});
      }
    });
    group.appendChild(btn);

    if (isExpanded) {
      const sub = document.createElement('div');
      sub.className = 'project-sessions';

      const newBtn = document.createElement('button');
      newBtn.className = 'project-session-row new-chat';
      newBtn.innerHTML = `<span>+ New chat in ${escapeHtml(p.name)}</span>`;
      newBtn.addEventListener('click', () => {
        selectProject(p, true);
        startNewChat();
        $('prompt-input').focus();
      });
      sub.appendChild(newBtn);

      if (!state.projectSessions.has(p.id)) {
        const loading = document.createElement('div');
        loading.className = 'project-session-empty';
        loading.textContent = 'Loading sessions…';
        sub.appendChild(loading);
      } else {
        const rows = sortWithStars(state.projectSessions.get(p.id) || []);
        if (rows.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'project-session-empty';
          empty.textContent = 'No sessions yet';
          sub.appendChild(empty);
        } else {
          for (const s of rows.slice(0, 10)) {
            sub.appendChild(sessionRowEl(s, 'project-session-row'));
          }
        }
      }
      group.appendChild(sub);
    }

    list.appendChild(group);

    if (isArea) {
      const chip = document.createElement('button');
      chip.className = 'quick-chip' + (isActive ? ' active' : '');
      chip.textContent = p.name;
      chip.addEventListener('click', () => {
        state.expandedProjectId = p.id;
        selectProject(p, false);
        loadProjectSessions(p).catch(() => {});
      });
      chips.appendChild(chip);
    }
  }
}

async function selectProject(proj, closeDrawer) {
  state.activeProject = proj;
  localStorage.setItem('hm_project_id', proj.id);
  updateProjectUI();
  renderProjectLists();
  if (closeDrawer) closeOverlays();

  if (state.activeSessionId && !state.sessionHasTurns && proj.primary_path) {
    try {
      await rpc('session.cwd.set', { session_id: state.activeSessionId, cwd: proj.primary_path });
    } catch {}
  } else if (state.sessionHasTurns && closeDrawer) {
    startNewChat();
  }
}

async function loadSessions() {
  // REST listing carries cwd + last_active (needed for folders, unread dots, and Chat Status); RPC is the fallback.
  // Hermes API caps `limit` at 100 (limit=150 returns 422).
  try {
    const r = await fetch('/api/sessions?limit=100');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    // Cron + one-shot runs are machine traffic, not chats (RPC session.list hid them too).
    const HIDDEN_SOURCES = new Set(['cron', 'oneshot']);
    state.sessions = (d.sessions || [])
      .filter((s) => !s.hidden && !s.archived && (!HIDDEN_SOURCES.has(s.source) || isStarred(s.id)))
      .slice(0, 100);
  } catch {
    const res = await rpc('session.list', { limit: 35 });
    state.sessions = res.sessions || [];
  }
  await loadMissingFavorites();
  // Looking at it right now counts as seen (watermark using host timestamp).
  if (state.activeStoredId && document.visibilityState === 'visible') {
    const cur = findSessionRow(state.activeStoredId);
    if (cur) markSeen(cur.id, sessionLastActive(cur));
  }
  renderSessionList();
  renderProjectLists();
  if (!state.activeProject) renderHomeProjectSessions();
  if (state.expandedProjectId) {
    const p = state.projects.find((x) => x.id === state.expandedProjectId);
    if (p) loadProjectSessions(p).catch(() => {});
  }
}

// ── Unread / seen tracking ────────────────────────────────────────────
async function loadSeen() {
  try {
    const r = await fetch('/api/mobile/seen');
    if (r.ok) state.seen = (await r.json()).seen || {};
  } catch {}
}

let seenFlushTimer = null;
const seenPending = {};
function flushSeenNow() {
  clearTimeout(seenFlushTimer);
  seenFlushTimer = null;
  if (Object.keys(seenPending).length === 0) return;
  const body = { seen: { ...seenPending } };
  for (const k of Object.keys(seenPending)) delete seenPending[k];
  fetch('/api/mobile/seen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
}

function hostNowSeconds(storedId) {
  // Prefer the host's own session timestamp when available (avoids phone↔host clock skew).
  const row = storedId ? findSessionRow(storedId) : null;
  const rowTs = sessionLastActive(row);
  if (rowTs > 0) return rowTs;
  let maxHost = 0;
  for (const s of state.sessions) {
    const t = sessionLastActive(s);
    if (t > maxHost) maxHost = t;
  }
  return maxHost > 0 ? maxHost : Date.now() / 1000;
}

function markSeen(storedId, ts) {
  if (!storedId) return;
  const n = Number(ts);
  const v = Number.isFinite(n) && n > 0 ? n : hostNowSeconds(storedId);
  if ((state.seen[storedId] || 0) >= v) return;
  state.seen[storedId] = v;
  seenPending[storedId] = v;
  clearTimeout(seenFlushTimer);
  seenFlushTimer = setTimeout(flushSeenNow, 400);
}

function sessionLastActive(s) {
  return Number(s?.last_active || s?.started_at || 0);
}

function findSessionRow(id) {
  let best = null;
  for (const s of [state.sessions.find((x) => x.id === id), state.favExtra.get(id),
    ...[...state.projectSessions.values()].map((rows) => rows.find((x) => x.id === id))]) {
    if (s && (!best || sessionLastActive(s) > sessionLastActive(best))) best = s;
  }
  return best;
}

function isSessionRunning(storedId) {
  if (storedId === state.activeStoredId && state.streaming) return true;
  for (const bg of state.bgSessions.values()) if (bg.storedId === storedId && !bg.done) return true;
  return false;
}

// Unread = new activity after the last time this phone looked at it. Only sessions you've opened
// or started on mobile are tracked, so cron/Signal traffic doesn't light everything up.
function isSessionUnread(s) {
  if (!s || s.id === state.activeStoredId) return false;
  const seen = state.seen[s.id];
  if (seen == null) return false;
  return sessionLastActive(s) > seen + 1;
}

function sessionDotHtml(s) {
  if (isSessionRunning(s.id)) return '<span class="sess-dot running" title="Working"></span>';
  if (isSessionUnread(s)) return '<span class="sess-dot unread" title="New responses"></span>';
  return '';
}

function updateMenuBadge() {
  // Merge every list we hold, keeping the freshest copy of each session.
  const all = new Map();
  const add = (s) => {
    const prev = all.get(s.id);
    if (!prev || sessionLastActive(s) > sessionLastActive(prev)) all.set(s.id, s);
  };
  state.sessions.forEach(add);
  state.favExtra.forEach(add);
  for (const rows of state.projectSessions.values()) rows.forEach(add);
  let n = 0;
  for (const s of all.values()) if (isSessionUnread(s) && !isSessionRunning(s.id)) n++;
  const btn = $('btn-drawer');
  if (!btn) return;
  let badge = btn.querySelector('.menu-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'menu-badge';
    btn.appendChild(badge);
  }
  badge.classList.toggle('hidden', n === 0);
  btn.setAttribute('aria-label', n ? `Projects & chats — ${n} unread` : 'Projects & chats');
}

async function loadMissingFavorites() {
  // Always refresh favorited sessions outside the recent listing so their last_active/title stay current.
  const starredIds = Object.keys(state.starred || {});
  const starredSet = new Set(starredIds);
  for (const id of [...state.favExtra.keys()]) {
    if (!starredSet.has(id) || state.sessions.some((s) => s.id === id)) state.favExtra.delete(id);
  }
  const outside = starredIds.filter((id) => !state.sessions.some((s) => s.id === id));
  await Promise.all(outside.slice(0, 20).map(async (id) => {
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(id)}`);
      if (!r.ok) return;
      const d = await r.json();
      const row = d.session || d;
      if (row?.id) state.favExtra.set(id, row);
    } catch {}
  }));
}

function projectForSession(s) {
  const cwd = s?.cwd || '';
  if (!cwd) {
    // Brand-new rows can list before their cwd lands; fall back to folder membership we already know.
    for (const p of state.projects) if ((state.projectSessions.get(p.id) || []).some((x) => x.id === s?.id)) return p;
    return null;
  }
  let best = null;
  for (const p of state.projects) {
    const root = (p.primary_path || '').replace(/\/+$/, '');
    if (root && (cwd === root || cwd.startsWith(root + '/')) && (!best || root.length > best.primary_path.length)) best = p;
  }
  return best;
}

function sessionRowEl(s, cls = 'nav-item', extraHtml = '') {
  const isActive = state.activeStoredId === s.id;
  const starred = isStarred(s.id);
  const row = document.createElement('div');
  row.className = `${cls} sess-row${isActive ? ' active' : ''}${isSessionUnread(s) ? ' unread' : ''}`;
  const title = s.title || s.preview || s.id;
  const when = formatRelTime(s.last_active || s.started_at);
  row.innerHTML = `
    <div class="nav-item-col" role="button" tabindex="0">
      <div class="nav-item-title">${escapeHtml(title)}</div>
      <div class="nav-item-sub">${when ? escapeHtml(when) + ' · ' : ''}${s.message_count || 0} msgs${s.source && s.source !== 'local' ? ' · ' + escapeHtml(s.source) : ''}</div>
      ${extraHtml}
    </div>
    ${sessionDotHtml(s)}
    <button class="rename-btn" aria-label="Rename session" title="Rename">✎</button>
    <button class="star-btn${starred ? ' starred' : ''}" aria-label="${starred ? 'Unfavorite' : 'Favorite'}">${starred ? '★' : '☆'}</button>`;
  const col = row.querySelector('.nav-item-col');
  col.addEventListener('click', () => {
    if (row.dataset.longPressed) { delete row.dataset.longPressed; return; }
    resumeSession(s.id);
  });
  attachLongPress(col, () => { markLongPressed(row); promptRename(s); });
  row.querySelector('.rename-btn').addEventListener('click', (e) => { e.stopPropagation(); promptRename(s); });
  row.querySelector('.star-btn').addEventListener('click', (e) => toggleStar(s.id, e));
  return row;
}

function markLongPressed(el) {
  el.dataset.longPressed = '1';
  // Auto-clear so if iOS suppresses the post-prompt click, the next normal tap isn't swallowed.
  setTimeout(() => { delete el.dataset.longPressed; }, 800);
}

function attachLongPress(el, fn, ms = 550) {
  let timer = null, startX = 0, startY = 0;
  const cancel = () => { clearTimeout(timer); timer = null; };
  el.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    startX = t.clientX; startY = t.clientY;
    timer = setTimeout(() => { timer = null; fn(); }, ms);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (Math.abs(t.clientX - startX) > 8 || Math.abs(t.clientY - startY) > 8) cancel();
  }, { passive: true });
  el.addEventListener('touchend', cancel);
  el.addEventListener('touchcancel', cancel);
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); });
}

function promptRename(s) {
  const current = s.title || s.preview || '';
  const next = window.prompt('Rename session', current);
  if (next == null) return;
  const title = next.trim();
  if (!title || title === current) return;
  renameSession(s.id, title);
}

// Writes the title to the shared state.db via the gateway's session.title (title_source=user,
// so auto-titling won't overwrite it) — Hermes desktop reads the same row.
async function renameSession(storedId, title) {
  if (!state.connected) { showToast('Not connected'); return; }
  let runtimeSid = null;
  let openedTemp = false;
  if (storedId === state.activeStoredId && state.activeSessionId) runtimeSid = state.activeSessionId;
  for (const [sid, bg] of state.bgSessions) if (!runtimeSid && bg.storedId === storedId) runtimeSid = sid;
  try {
    if (!runtimeSid) {
      const res = await rpc('session.resume', { session_id: storedId, lazy: true, omit_messages: true });
      runtimeSid = res.session_id;
      // Always close the temporary handle we opened (even if running on desktop) unless it became active/bg.
      openedTemp = Boolean(runtimeSid);
    }
    const r = await rpc('session.title', { session_id: runtimeSid, title });
    const applied = r?.title || title;
    for (const s of [state.sessions.find((x) => x.id === storedId), state.favExtra.get(storedId),
      ...[...state.projectSessions.values()].map((rows) => rows.find((x) => x.id === storedId))]) {
      if (s) s.title = applied;
    }
    renderSessionList();
    renderProjectLists();
    renderHomeProjectSessions();
    // Refresh active search results if the search panel is currently showing
    const searchInput = $('session-search');
    if (searchInput && searchInput.value.trim()) runSessionSearch(searchInput.value);
    showToast(r?.pending ? 'Renamed (saves after first message)' : 'Renamed');
    scheduleSessionsReload();
  } catch (e) {
    showToast('Rename failed: ' + e.message, 3500);
  } finally {
    if (openedTemp && runtimeSid && runtimeSid !== state.activeSessionId && !state.bgSessions.has(runtimeSid)) {
      rpc('session.close', { session_id: runtimeSid }).catch(() => {});
    }
  }
}

// ── Session search: instant title filter + host full-text search (titles + message bodies) ──
let searchTimer = null;
let searchSeq = 0;
function knownSessionRows() {
  const all = new Map();
  const add = (s) => { if (s?.id && (!all.has(s.id) || sessionLastActive(s) > sessionLastActive(all.get(s.id)))) all.set(s.id, s); };
  state.sessions.forEach(add);
  state.favExtra.forEach(add);
  for (const rows of state.projectSessions.values()) rows.forEach(add);
  return [...all.values()];
}

function snippetHtml(snip) {
  if (!snip) return '';
  const clean = String(snip).replace(/\\+[nrt]/g, ' ').replace(/\\+"/g, '"').replace(/\s+/g, ' ').trim().slice(0, 220);
  const escaped = escapeHtml(clean);
  // Balance <mark> tags: only wrap paired >>>...<<< markers so literal >>> in text never leaves an unclosed <mark>.
  let html = '';
  let i = 0;
  while (i < escaped.length) {
    const open = escaped.indexOf('&gt;&gt;&gt;', i);
    if (open < 0) {
      html += escaped.slice(i);
      break;
    }
    const close = escaped.indexOf('&lt;&lt;&lt;', open + 12);
    if (close < 0) {
      html += escaped.slice(i);
      break;
    }
    html += escaped.slice(i, open) + '<mark>' + escaped.slice(open + 12, close) + '</mark>';
    i = close + 12;
  }
  return `<div class="search-snippet">${html}</div>`;
}

function renderSearchResults(q, rows, statusText) {
  const box = $('search-list');
  box.innerHTML = '';
  $('search-status').textContent = statusText;
  for (const { s, snippet } of rows) box.appendChild(sessionRowEl(s, 'nav-item', snippetHtml(snippet)));
  if (!rows.length) box.innerHTML = `<div class="project-session-empty">No sessions match “${escapeHtml(q)}”</div>`;
}

function runSessionSearch(raw) {
  const q = raw.trim();
  const searching = q.length > 0;
  state.lastSearchQuery = q;
  $('search-results').classList.toggle('hidden', !searching);
  $('drawer-sections').classList.toggle('hidden', searching);
  clearTimeout(searchTimer);
  // Always bump searchSeq so any in-flight fetch from a previous query is discarded even when clearing.
  const seq = ++searchSeq;
  if (!searching) return;
  const needle = q.toLowerCase();
  const local = knownSessionRows()
    .filter((s) => `${s.title || ''} ${s.preview || ''}`.toLowerCase().includes(needle))
    .sort((a, b) => sessionLastActive(b) - sessionLastActive(a))
    .map((s) => ({ s, snippet: '' }));
  renderSearchResults(q, local, local.length ? 'Searching messages…' : 'Searching…');
  searchTimer = setTimeout(async () => {
    try {
      const r = await fetch(`/api/sessions/search?q=${encodeURIComponent(q)}&limit=30&exclude_sources=cron,oneshot`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (seq !== searchSeq) return;
      const merged = new Map(local.map((x) => [x.s.id, x]));
      for (const hit of d.results || []) {
        const id = hit.session_id || hit.id;
        if (!id) continue;
        const known = findSessionRow(id);
        const s = { ...hit, ...(known || {}), id, title: (known?.title || hit.title || '') };
        const prev = merged.get(id);
        merged.set(id, { s, snippet: hit.snippet || prev?.snippet || '' });
      }
      const rows = [...merged.values()].sort((a, b) => sessionLastActive(b.s) - sessionLastActive(a.s));
      renderSearchResults(q, rows, `${rows.length} result${rows.length === 1 ? '' : 's'}`);
    } catch (e) {
      if (seq === searchSeq) renderSearchResults(q, local, `${local.length} title matches · message search failed`);
    }
  }, 280);
}

function clearSessionSearch() {
  const input = $('session-search');
  if (input && input.value) { input.value = ''; runSessionSearch(''); }
}

function renderSessionList() {
  // Favorites (any folder), then Folders (renderProjectLists), then everything else.
  const favBox = $('fav-list');
  const favIds = Object.entries(state.starred || {}).sort((a, b) => b[1] - a[1]).map(([id]) => id);
  favBox.innerHTML = '';
  let favCount = 0;
  for (const id of favIds) {
    const s = findSessionRow(id);
    if (!s) continue;
    favBox.appendChild(sessionRowEl(s));
    favCount++;
  }
  $('fav-section').classList.toggle('hidden', favCount === 0);

  const list = $('session-list');
  list.innerHTML = '';
  const others = state.sessions.filter((s) => !isStarred(s.id) && !projectForSession(s));
  for (const s of others) list.appendChild(sessionRowEl(s));
  if (others.length === 0) list.innerHTML = '<div class="project-session-empty">No other chats</div>';
  updateMenuBadge();
}

async function resumeSession(storedId) {
  closeOverlays();
  clearSessionSearch();
  state.sessionGen++;
  const reqSeq = ++state.resumeReqSeq;
  // Never interrupt: a running turn keeps working on the host in the background.
  parkActiveSession();
  state.activeSessionId = null;

  showToast('Opening session…');
  try {
    const res = await rpc('session.resume', { session_id: storedId });
    if (reqSeq !== state.resumeReqSeq) {
      // A newer resume superseded this one — release it unless it's mid-turn
      if (res?.session_id && state.connected && !res.running && !state.bgSessions.has(res.session_id)) {
        rpc('session.close', { session_id: res.session_id }).catch(() => {});
      }
      return;
    }
    adoptBgSession(res.session_id);
    state.activeSessionId = res.session_id;
    state.activeStoredId = res.stored_session_id || storedId;
    const hostTs = Number(res.info?.last_active || res.last_active || 0) || hostNowSeconds(storedId);
    markSeen(storedId, hostTs);
    if (state.activeStoredId !== storedId) markSeen(state.activeStoredId, hostTs);
    updateMenuBadge();
    state.sessionHasTurns = (res.messages || []).length > 0;
    if (res.info?.model) {
      state.currentModel = res.info.model;
      state.currentProvider = normalizeProviderSlug(res.info.provider || state.currentProvider);
      updateModelPill();
    }
    const resumedProject = (res.info?.project?.id && state.projects.find((p) => p.id === res.info.project.id))
      || projectForSession({ id: storedId, cwd: res.info?.cwd || findSessionRow(storedId)?.cwd || '' });
    if ((resumedProject?.id || null) !== (state.activeProject?.id || null)) {
      state.activeProject = resumedProject || null;
      updateProjectUI();
      renderProjectLists();
    }
    renderHistory(res.messages || []);
    if (res.running) beginStreamBubble(res.session_id);
    renderSessionList();
  } catch (e) {
    if (reqSeq === state.resumeReqSeq) {
      showToast('Could not open session: ' + e.message, 3500);
    }
  }
}

function extractMessageText(m) {
  if (!m) return '';
  if (typeof m.text === 'string' && m.text.trim()) return m.text;
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n');
  }
  return '';
}

function isHiddenInternalMessage(m) {
  if (!m) return true;
  if (m.display_kind === 'hidden' || m._compressed_summary === true || m._compressed_summary === 1) return true;
  const txt = extractMessageText(m).trim();
  return /^\[PRIOR CONTEXT\b/i.test(txt) || /^<context_summary>/i.test(txt);
}

function renderHistory(messages) {
  revokeAllBlobUrls();
  const box = $('messages');
  box.innerHTML = '';
  const visible = (messages || []).filter(
    (m) => !isHiddenInternalMessage(m) && (m.role === 'user' || m.role === 'assistant') && extractMessageText(m).trim()
  );
  if (visible.length === 0) {
    setHomeMode(true);
    return;
  }
  setHomeMode(false);
  for (const m of visible) {
    const text = extractMessageText(m);
    if (!text.trim()) continue;
    appendMessage(m.role, text, { model: m.model || '', rowId: m.row_id ?? null });
  }
  scrollChatToBottom(true);
}

function startNewChat() {
  state.sessionGen++;
  state.resumeReqSeq++;
  parkActiveSession();
  state.activeSessionId = null;
  state.activeStoredId = null;
  state.sessionHasTurns = false;
  clearPendingAttachments();
  revokeAllBlobUrls();
  $('messages').innerHTML = '';
  setHomeMode(true);
  renderSessionList();
  renderProjectLists();
  if (state.activeProject) {
    loadProjectSessions(state.activeProject).catch(() => {});
  }
  updateSendButtons();
}

// ── Models (Venice, Local · Darkbloom, oMLX, Anthropic, Nous) ─────────
function normalizeProviderSlug(raw) {
  if (!raw) return 'venice';
  return String(raw).replace(/^custom:/, '');
}

async function loadModelOptions(refresh = false, preserveActiveSessionModel = false) {
  const url = `/api/model/options${refresh ? '?refresh=true' : ''}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  state.providers = data.providers || [];

  // Don't overwrite the model of an already-resumed session on reconnect
  if (!(preserveActiveSessionModel && state.activeStoredId)) {
    const savedModel = localStorage.getItem('hm_model');
    const savedProv = localStorage.getItem('hm_provider');
    const savedValid = savedModel && savedProv &&
      state.providers.some((p) => p.slug === savedProv && (p.models || []).includes(savedModel));
    if (savedValid) {
      state.currentModel = savedModel;
      state.currentProvider = savedProv;
    } else if (data.current_model) {
      state.currentModel = data.current_model;
      state.currentProvider = normalizeProviderSlug(data.current_provider || 'venice');
    }
  }
  updateModelPill();
  renderModelSheet();
}

function providerDisplayName(slug) {
  const p = state.providers.find((x) => x.slug === slug);
  return p ? p.name : slug;
}

function updateModelPill() {
  const pName = providerDisplayName(state.currentProvider);
  $('active-model-label').textContent = `${pName} · ${state.currentModel}`;
}

function renderModelSheet() {
  const tabs = $('provider-tabs');
  const list = $('model-list');
  const q = ($('model-search').value || '').trim().toLowerCase();

  // Tabs
  tabs.innerHTML = '';
  const allTab = document.createElement('button');
  allTab.className = 'provider-tab' + (state.selectedProviderTab === 'all' ? ' active' : '');
  allTab.textContent = 'All';
  allTab.addEventListener('click', () => { state.selectedProviderTab = 'all'; renderModelSheet(); });
  tabs.appendChild(allTab);

  // Order nicely: Venice, Local · Darkbloom, oMLX, Anthropic, then rest
  const rank = { venice: 0, darkbloom: 1, omlx: 2, anthropic: 3, nous: 4 };
  const sortedProviders = [...state.providers].sort((a, b) => (rank[a.slug] ?? 99) - (rank[b.slug] ?? 99));

  for (const p of sortedProviders) {
    const t = document.createElement('button');
    t.className = 'provider-tab' + (state.selectedProviderTab === p.slug ? ' active' : '');
    t.textContent = `${p.name} (${(p.models || []).length})`;
    t.addEventListener('click', () => { state.selectedProviderTab = p.slug; renderModelSheet(); });
    tabs.appendChild(t);
  }

  // Models
  list.innerHTML = '';
  const visibleProviders = state.selectedProviderTab === 'all'
    ? sortedProviders
    : sortedProviders.filter((p) => p.slug === state.selectedProviderTab);

  let count = 0;
  for (const p of visibleProviders) {
    const models = (p.models || []).filter((m) => !q || m.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
    if (models.length === 0) continue;

    const head = document.createElement('div');
    head.className = 'model-group-title';
    head.textContent = p.name;
    list.appendChild(head);

    for (const m of models) {
      count++;
      const isActive = state.currentModel === m && state.currentProvider === p.slug;
      const row = document.createElement('button');
      row.className = 'model-row' + (isActive ? ' active' : '');
      row.innerHTML = `<span>${escapeHtml(m)}</span><span class="model-row-badge">${isActive ? 'Active' : ''}</span>`;
      row.addEventListener('click', () => switchModel(p.slug, m));
      list.appendChild(row);
    }
  }

  if (count === 0) {
    list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text-soft)">No matching models</div>';
  }
}

async function switchModel(providerSlug, modelName) {
  closeOverlays();

  const applyModel = () => {
    state.currentProvider = providerSlug;
    state.currentModel = modelName;
    localStorage.setItem('hm_provider', providerSlug);
    localStorage.setItem('hm_model', modelName);
    updateModelPill();
  };

  if (state.activeSessionId && state.sessionHasTurns) {
    // Hermes 1.x: a model pick is a revision-fenced `session.mutate` (operation 'model'), never
    // `config.set` (refused with use_session_mutation_model). CAS tuple comes from a fresh resume;
    // mid-turn the owner defers the pick to the next turn (status 'deferred').
    const sid = state.activeSessionId;
    const mutateModel = async (confirm) => {
      const snap = await rpc('session.resume', { session_id: sid, lazy: true, omit_messages: true });
      if (!Number.isSafeInteger(snap?.revision) || !Number.isSafeInteger(snap?.execution_generation)) {
        throw new Error('session revision unavailable');
      }
      return rpc('session.mutate', {
        session_id: sid,
        request_id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        expected_revision: snap.revision,
        expected_generation: snap.execution_generation,
        operation: 'model',
        payload: { model: modelName, provider: providerSlug, ...(confirm ? { confirm } : {}) },
      });
    };
    try {
      let res = await mutateModel();
      if (res?.status === 'confirmation_required' && typeof res.confirm === 'string') {
        const msg = res.confirm_message || `Switch to ${modelName}? This model may have higher cost.`;
        if (!window.confirm(msg)) {
          showToast('Model switch cancelled');
          return;
        }
        res = await mutateModel(res.confirm);
        if (res?.status === 'confirmation_required') throw new Error('session changed — try again');
      }
      if (state.activeSessionId !== sid) return;
      applyModel();
      if (res?.status === 'deferred') {
        showToast(`${modelName} will take over after this turn`);
      } else {
        showToast(res?.note || `Switched to ${modelName} (${providerDisplayName(providerSlug)})`);
      }
    } catch (e) {
      showToast(`Model switch failed: ${e.message}`, 3500);
    }
  } else {
    if (state.activeSessionId) {
      rpc('session.close', { session_id: state.activeSessionId }).catch(() => {});
      state.activeSessionId = null;
    }
    applyModel();
    showToast(`Model: ${modelName} (${providerDisplayName(providerSlug)})`);
  }
}

// ── Attachments (photos & files from phone) ──────────────────────────
function formatBytes(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExt(name) {
  const m = String(name || '').match(/\.([a-zA-Z0-9]+)$/);
  return m ? m[1].toLowerCase() : 'file';
}

function renderAttachTray() {
  const tray = $('attach-tray');
  tray.innerHTML = '';
  if (state.pendingAttachments.length === 0) {
    tray.classList.add('hidden');
    return;
  }
  tray.classList.remove('hidden');
  for (const att of state.pendingAttachments) {
    const chip = document.createElement('div');
    chip.className = 'attach-chip';
    if (att.kind === 'image' && att.previewUrl) {
      chip.innerHTML = `
        <img class="attach-thumb" src="${att.previewUrl}" alt="" />
        <div class="attach-info">
          <div class="attach-name">${escapeHtml(att.name)}</div>
          <div class="attach-meta">${formatBytes(att.size)}</div>
        </div>
        <button class="attach-remove" aria-label="Remove">✕</button>
      `;
    } else {
      chip.innerHTML = `
        <div class="attach-icon">${escapeHtml(fileExt(att.name).slice(0, 4))}</div>
        <div class="attach-info">
          <div class="attach-name">${escapeHtml(att.name)}</div>
          <div class="attach-meta">${formatBytes(att.size)}</div>
        </div>
        <button class="attach-remove" aria-label="Remove">✕</button>
      `;
    }
    chip.querySelector('.attach-remove').onclick = () => removePendingAttachment(att.id);
    tray.appendChild(chip);
  }
}

function addPendingFiles(fileList) {
  for (const file of Array.from(fileList || [])) {
    if (file.size > 15 * 1024 * 1024) {
      showToast(`${file.name} exceeds 15 MB limit`, 3200);
      continue;
    }
    const isImage = (file.type || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(file.name);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const previewUrl = isImage ? URL.createObjectURL(file) : '';
    if (previewUrl) state.blobUrls.add(previewUrl);
    state.pendingAttachments.push({
      id,
      file,
      name: file.name || (isImage ? 'photo.jpg' : 'attachment'),
      size: file.size,
      kind: isImage ? 'image' : 'file',
      previewUrl,
    });
  }
  renderAttachTray();
  updateSendButtons();
}

function removePendingAttachment(id) {
  const idx = state.pendingAttachments.findIndex((a) => a.id === id);
  if (idx !== -1) {
    const [removed] = state.pendingAttachments.splice(idx, 1);
    if (removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
  }
  renderAttachTray();
  updateSendButtons();
}

function clearPendingAttachments() {
  for (const a of state.pendingAttachments) {
    if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
  }
  state.pendingAttachments = [];
  renderAttachTray();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onloadend = () => {
      const res = String(fr.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    fr.onerror = reject;
    fr.readAsDataURL(file);
  });
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onloadend = () => resolve(String(fr.result || ''));
    fr.onerror = reject;
    fr.readAsDataURL(file);
  });
}

async function uploadAndAttachAll(sid, attachments) {
  const refs = [];
  for (const att of attachments) {
    if (att.kind === 'image') {
      const b64 = await fileToBase64(att.file);
      await rpc('image.attach_bytes', {
        session_id: sid,
        content_base64: b64,
        filename: att.name,
        ext: fileExt(att.name),
      });
    } else {
      const dataUrl = await fileToDataUrl(att.file);
      const res = await rpc('file.attach', {
        session_id: sid,
        data_url: dataUrl,
        name: att.name,
      });
      if (res?.ref_text) refs.push(res.ref_text);
    }
  }
  return refs;
}

// ── Chat Send & Streaming ─────────────────────────────────────────────
async function ensureSession(expectedGen = state.sessionGen) {
  if (state.activeSessionId) return state.activeSessionId;
  const cwd = state.activeProject?.primary_path || '';
  const params = {
    source: 'gui',
    model: state.currentModel,
    provider: state.currentProvider,
  };
  if (cwd) params.cwd = cwd;
  const res = await rpc('session.create', params);
  if (expectedGen !== state.sessionGen) {
    // User switched sessions while session.create was in flight; don't clobber the active session.
    if (res?.session_id && state.connected) {
      rpc('session.close', { session_id: res.session_id }).catch(() => {});
    }
    const err = new Error('Session changed while creating chat');
    err.aborted = true;
    throw err;
  }
  state.activeSessionId = res.session_id;
  state.activeStoredId = res.stored_session_id;
  markSeen(state.activeStoredId, Number(res.last_active || res.info?.last_active || 0) || hostNowSeconds(state.activeStoredId));
  return state.activeSessionId;
}

function appendMessage(role, text, meta = {}) {
  setHomeMode(false);
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;

  if (role === 'assistant') {
    const tools = document.createElement('div');
    tools.className = 'tool-strip';
    wrap.appendChild(tools);

    const think = document.createElement('div');
    think.className = 'thinking-line hidden';
    wrap.appendChild(think);
  }

  if (role === 'user' && Array.isArray(meta.attachments) && meta.attachments.length > 0) {
    const attRow = document.createElement('div');
    attRow.className = 'msg-attachments';
    for (const att of meta.attachments) {
      if (att.kind === 'image' && att.previewUrl) {
        const img = document.createElement('img');
        img.className = 'msg-attach-img';
        img.src = att.previewUrl;
        img.alt = att.name;
        attRow.appendChild(img);
      } else {
        const pill = document.createElement('span');
        pill.className = 'msg-attach-file';
        pill.textContent = `📎 ${att.name}`;
        attRow.appendChild(pill);
      }
    }
    wrap.appendChild(attRow);
  }

  if (text || role === 'assistant') {
    const bubble = document.createElement('div');
    bubble.className = role === 'assistant' ? 'msg-bubble md' : 'msg-bubble';
    if (role === 'assistant') {
      bubble.innerHTML = renderMarkdown(text);
    } else {
      bubble.innerHTML = linkifyPlainText(text);
    }
    wrap.appendChild(bubble);
  }

  if (role === 'assistant') {
    const metaEl = document.createElement('div');
    metaEl.className = 'msg-meta';
    const label = document.createElement('span');
    label.className = 'msg-model-label';
    label.textContent = meta.model || '';
    metaEl.appendChild(label);

    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    const mkBtn = (cls, title, svg, onClick) => {
      const b = document.createElement('button');
      b.className = `msg-act ${cls}`;
      b.setAttribute('aria-label', title);
      b.title = title;
      b.innerHTML = svg;
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
      actions.appendChild(b);
      return b;
    };
    mkBtn('copy', 'Copy',
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
      (b) => copyMessageText(wrap.dataset.rawText || text, b));
    mkBtn('regen', 'Regenerate',
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15.5-6.3L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.3L3 16"/><path d="M3 21v-5h5"/></svg>',
      () => regenerateFrom(wrap));
    mkBtn('speak', 'Read aloud',
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></svg>',
      () => speakText(wrap.dataset.rawText || text));
    metaEl.appendChild(actions);
    wrap.appendChild(metaEl);
    wrap.dataset.rawText = text;
  } else if (role === 'user') {
    wrap.dataset.rawText = text;
    if (meta.rowId != null) wrap.dataset.rowId = String(meta.rowId);
    if (Array.isArray(meta.attachments) && meta.attachments.length > 0) {
      wrap._attachments = meta.attachments;
    }
    // Long-press your own message to copy it (only when no link was tapped and no text is selected).
    const bubble = wrap.querySelector('.msg-bubble');
    if (bubble) attachLongPress(bubble, () => {
      if (window.getSelection && String(window.getSelection()).trim()) return;
      copyMessageText(wrap.dataset.rawText || text);
    });
  }

  $('messages').appendChild(wrap);
  scrollChatToBottom();
  return wrap;
}

async function sendPrompt(rawText, presetAttachments, submitExtra = null, opts = {}) {
  const fromComposer = rawText == null;
  const text = (rawText ?? $('prompt-input').value).trim();
  const attachments = presetAttachments ? [...presetAttachments] : [...state.pendingAttachments];
  if (!text && attachments.length === 0) return false;

  // Unlock shared Audio element on user tap so iOS Safari allows auto-playback after message.complete
  if (state.voiceReadAloud) unlockAudioPlayer();

  if (fromComposer) {
    $('prompt-input').value = '';
    autoResizeInput();
  }
  if (!presetAttachments) {
    state.pendingAttachments = [];
    renderAttachTray();
  }

  // Busy: queue like Hermes desktop; the user can Steer any queued item into the live turn.
  if (state.streaming) {
    state.queue.push({ id: `q${Date.now()}${Math.random().toString(36).slice(2, 6)}`, text, attachments });
    updateSendButtons();
    return true;
  }
  const gen = state.sessionGen;
  state.stopRequested = false;
  state.steeredThisTurn = false;
  updateSendButtons();

  const userMsgEl = appendMessage('user', opts.display || text, { attachments });
  // Keep the full prompt for Regenerate when the bubble shows a shorter display text.
  if (opts.display && userMsgEl) userMsgEl.dataset.rawText = text;
  state.streaming = true;
  state.streamBuffer = '';
  state.streamTools.clear();
  state.streamMsgEl = appendMessage('assistant', '', { model: `${providerDisplayName(state.currentProvider)} · ${state.currentModel}` });
  const assistantMsgEl = state.streamMsgEl;
  const thinkEl = state.streamMsgEl.querySelector('.thinking-line');
  thinkEl.textContent = attachments.length > 0 ? 'Uploading attachments…' : 'Thinking…';
  thinkEl.classList.remove('hidden');
  scrollChatToBottom(true);
  updateSendButtons();

  try {
    const sid = await ensureSession(gen);
    if (gen !== state.sessionGen) {
      return false;
    }
    state.streamSessionId = sid;
    let finalPrompt = text;
    if (attachments.length > 0) {
      const refs = await uploadAndAttachAll(sid, attachments);
      if (gen !== state.sessionGen) return false;
      if (refs.length > 0) {
        finalPrompt = [refs.join(' '), text].filter(Boolean).join('\n');
      }
      if (!finalPrompt) {
        finalPrompt = 'Please inspect the attached image(s)/file(s).';
      }
      thinkEl.textContent = 'Thinking…';
    }
    if (gen !== state.sessionGen) return false;
    state.sessionHasTurns = true;
    const submitRes = await rpc('prompt.submit', { session_id: sid, text: finalPrompt, ...(submitExtra || {}) });
    if (gen !== state.sessionGen) {
      // Turn started in the background after the user switched away — track it in bgSessions.
      if (sid && !state.bgSessions.has(sid)) {
        state.bgSessions.set(sid, { storedId: submitRes?.stored_session_id || null, closeTimer: null });
      }
      return true;
    }
    if (submitRes?.user_row_id != null && userMsgEl) userMsgEl.dataset.rowId = String(submitRes.user_row_id);
    return true;
  } catch (e) {
    if (e?.aborted || gen !== state.sessionGen) {
      return false;
    }
    // Restore user's text and attachments on send failure so nothing is lost
    if (fromComposer && text && !$('prompt-input').value.trim()) {
      $('prompt-input').value = text;
      autoResizeInput();
    }
    if (attachments.length > 0 && state.pendingAttachments.length === 0) {
      state.pendingAttachments = attachments;
      renderAttachTray();
    }
    userMsgEl?.remove();
    if (submitExtra?.truncate_before_row_id != null) {
      // Regenerate failure: remove the temporary assistant error bubble instead of leaving it after restored history.
      if (state.streamMsgEl === assistantMsgEl) {
        assistantMsgEl?.remove();
        state.streamMsgEl = null;
      }
      finishStreamError(e.message);
    } else {
      finishStreamError(e.message);
    }
    return false;
  }
}

// ── Message actions: copy / regenerate ────────────────────────────────
async function copyMessageText(text, btn) {
  const value = String(text || '');
  let ok = false;
  try {
    await navigator.clipboard.writeText(value);
    ok = true;
  } catch {
    // Fallback for contexts where the async clipboard API is blocked (iOS Safari needs setSelectionRange).
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { ta.setSelectionRange(0, value.length); } catch {}
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  if (btn && ok) {
    btn.classList.add('done');
    setTimeout(() => btn.classList.remove('done'), 1200);
  }
  showToast(ok ? 'Copied' : 'Copy failed', 1400);
}

// Regenerate = desktop's rewind: cut history before the user turn that produced this reply
// (truncate_before_row_id + confirm_truncate) and resubmit the same text (keeping attachments if available).
async function regenerateFrom(assistantEl) {
  if (state.streaming) { showToast('Wait for the current turn or tap Stop first'); return; }
  let userEl = assistantEl.previousElementSibling;
  while (userEl && !userEl.classList.contains('user')) userEl = userEl.previousElementSibling;
  if (!userEl) { showToast('Nothing to regenerate'); return; }
  const text = userEl.dataset.rawText || userEl.querySelector('.msg-bubble')?.textContent || '';
  const display = userEl.dataset.rawText && userEl.querySelector('.msg-bubble')?.textContent !== userEl.dataset.rawText
    ? userEl.querySelector('.msg-bubble')?.textContent
    : undefined;
  const attachments = Array.isArray(userEl._attachments) ? [...userEl._attachments] : [];
  const rowId = Number(userEl.dataset.rowId);
  if ((!text.trim() && attachments.length === 0) || !Number.isInteger(rowId)) {
    showToast('Can’t regenerate this one yet — reopen the session and try again', 3000);
    return;
  }
  if (!state.activeSessionId) { showToast('Not connected to this session'); return; }
  // Drop the old turn (and anything after it) from view; the host truncates the same span.
  const removed = [];
  for (let el = userEl; el; el = el.nextElementSibling) removed.push(el);
  // Rewinding the very first turn empties the transcript; the host needs explicit consent for that too.
  const isFirstTurn = $('messages').querySelector('.msg.user') === userEl;
  removed.forEach((el) => el.remove());
  const ok = await sendPrompt(text, attachments, {
    truncate_before_row_id: rowId,
    confirm_truncate: true,
    ...(isFirstTurn ? { confirm_empty_truncate: true } : {}),
  }, display ? { display } : {});
  if (!ok) {
    // Host refused the rewind (history unchanged) — restore the old turn cleanly with no leftover error bubble.
    const box = $('messages');
    for (const el of removed) box.appendChild(el);
  }
}

// ── Queue / Steer / Background sessions (Hermes desktop parity) ───────
function beginStreamBubble(sid, label = 'Working…') {
  state.streaming = true;
  state.streamSessionId = sid;
  state.streamBuffer = '';
  state.streamTools.clear();
  state.streamMsgEl = appendMessage('assistant', '', { model: `${providerDisplayName(state.currentProvider)} · ${state.currentModel}` });
  const thinkEl = state.streamMsgEl.querySelector('.thinking-line');
  thinkEl.textContent = label;
  thinkEl.classList.remove('hidden');
  scrollChatToBottom(true);
  updateSendButtons();
}

function revokeQueueItemBlobs(item) {
  for (const a of item?.attachments || []) {
    if (a?.previewUrl) {
      try { URL.revokeObjectURL(a.previewUrl); } catch {}
      state.blobUrls.delete(a.previewUrl);
    }
  }
}

function renderQueue() {
  const box = $('queue-list');
  if (!box) return;
  box.innerHTML = '';
  box.classList.toggle('hidden', state.queue.length === 0);
  if (state.queue.length === 0) return;
  const head = document.createElement('div');
  head.className = 'queue-head';
  head.textContent = state.streaming
    ? `${state.queue.length} queued — runs after this turn`
    : `${state.queue.length} queued${state.stopRequested ? ' — paused' : ''}`;
  box.appendChild(head);
  for (const item of state.queue) {
    const row = document.createElement('div');
    row.className = 'queue-item';
    const preview = item.text || item.attachments.map((a) => a.name).join(', ');
    const attachNote = item.attachments.length ? ` · 📎${item.attachments.length}` : '';
    // Steer only carries text; attachment items wait for their own turn (same as desktop).
    const canSteer = state.streaming && item.text && item.attachments.length === 0 && !item.steering;
    row.innerHTML = `
      <span class="queue-text">${escapeHtml(preview)}${attachNote}</span>
      ${state.streaming
        ? (canSteer ? '<button class="queue-btn steer" title="Correct the current turn now">Steer</button>' : '')
        : '<button class="queue-btn steer">Send</button>'}
      <button class="queue-btn remove" aria-label="Remove from queue">✕</button>`;
    row.querySelector('.steer')?.addEventListener('click', () => steerQueued(item.id));
    row.querySelector('.remove').addEventListener('click', () => {
      const removed = takeQueued(item.id);
      if (removed) revokeQueueItemBlobs(removed);
      renderQueue();
    });
    box.appendChild(row);
  }
}

function takeQueued(id) {
  const idx = state.queue.findIndex((q) => q.id === id);
  if (idx < 0) return null;
  const [item] = state.queue.splice(idx, 1);
  return item;
}

async function steerQueued(id) {
  const idx = state.queue.findIndex((q) => q.id === id);
  if (idx < 0) return;
  const item = state.queue[idx];
  if (item.steering) return;
  if (!state.streaming) {
    takeQueued(id);
    renderQueue();
    sendPrompt(item.text, item.attachments);
    return;
  }
  const sid = state.streamSessionId || state.activeSessionId;
  if (!sid) return;
  // Claim the item BEFORE awaiting session.redirect so drainQueue cannot send a duplicate if message.complete arrives mid-flight.
  item.steering = true;
  renderQueue();
  const gen = state.sessionGen;
  try {
    const fence = await controlFence(sid);
    const res = await rpc('session.redirect', { session_id: sid, text: item.text, execution_generation: fence.generation });
    if (res?.status !== 'redirected' && res?.status !== 'queued') throw new Error(res?.status || 'rejected');
    takeQueued(id);
    if (gen !== state.sessionGen) {
      renderQueue();
      return;
    }
    // If the turn already finished while redirect was in flight, the host keeps a 'queued' correction
    // durably and runs it on its own drain — sending it again here would run it twice.
    if (!state.streaming && res?.status === 'queued') {
      showToast('Queued — runs next on your host');
      renderQueue();
      return;
    }
    // Seal the partial reply, show the correction, and stream the redirected turn into a fresh bubble.
    if (state.streamMsgEl) {
      if (state.streamRenderRaf) { cancelAnimationFrame(state.streamRenderRaf); state.streamRenderRaf = null; }
      const bubble = state.streamMsgEl.querySelector('.msg-bubble');
      if (bubble) bubble.innerHTML = renderMarkdown(state.streamBuffer);
      state.streamMsgEl.querySelector('.thinking-line')?.classList.add('hidden');
      if (!state.streamBuffer.trim() && !state.streamMsgEl.querySelector('.tool-pill')) state.streamMsgEl.remove();
    }
    appendMessage('user', item.text, { rowId: res?.user_row_id ?? null });
    state.steeredThisTurn = true;
    beginStreamBubble(sid, 'Steering…');
    showToast(res.status === 'queued' ? 'Steer queued for next step' : 'Steered');
  } catch (e) {
    // Turn ended or agent can't redirect right now — release claim so it stays queued and runs next.
    item.steering = false;
    showToast('Couldn’t steer — it’ll run after this turn');
    if (!state.streaming && !state.stopRequested) setTimeout(drainQueue, 0);
  }
  renderQueue();
}

function drainQueue() {
  if (state.streaming || state.stopRequested || state.queue.length === 0) {
    renderQueue();
    return;
  }
  // Skip items currently claimed by an in-flight steerQueued() call.
  const idx = state.queue.findIndex((q) => !q.steering);
  if (idx < 0) {
    renderQueue();
    return;
  }
  const [next] = state.queue.splice(idx, 1);
  renderQueue();
  sendPrompt(next.text, next.attachments);
}

// Hand any client-side queue to the host so it keeps running without this tab.
// Only removes each item AFTER the server acknowledges it; unsent items remain in state.queue.
async function flushQueueToServer(sid, clearLocalOnFinish = false) {
  if (!sid || !state.connected || state.queue.length === 0) return;
  const snapshot = [...state.queue];
  for (const item of snapshot) {
    if (!state.connected) break;
    try {
      let finalPrompt = item.text;
      if (item.attachments.length) {
        const refs = await uploadAndAttachAll(sid, item.attachments);
        finalPrompt = [refs.join(' '), item.text].filter(Boolean).join('\n') || 'Please inspect the attached image(s)/file(s).';
      }
      await rpc('prompt.submit', { session_id: sid, text: finalPrompt, queued: true });
      // Server acked: remove only this item from state.queue.
      takeQueued(item.id);
      renderQueue();
    } catch (e) {
      console.warn('queue flush failed', e);
      break;
    }
  }
  if (clearLocalOnFinish) {
    for (const leftover of state.queue.splice(0)) revokeQueueItemBlobs(leftover);
    renderQueue();
  }
}

// Leave the current session without stopping it: running turns keep going on the host.
function parkActiveSession() {
  const sid = state.activeSessionId;
  const running = state.streaming && sid;
  // Leaving = "last looked at now"; anything the turn writes after this shows as unread.
  if (state.activeStoredId) markSeen(state.activeStoredId, hostNowSeconds(state.activeStoredId));
  if (sid && state.queue.length) {
    // Hand queued follow-ups to the host for this departing session; clear local queue only after handing off.
    flushQueueToServer(sid, true);
  } else {
    for (const q of state.queue.splice(0)) revokeQueueItemBlobs(q);
  }
  state.stopRequested = false;
  resetStream();
  if (!sid || !state.connected) return;
  if (running) {
    state.bgSessions.set(sid, { storedId: state.activeStoredId, closeTimer: null });
  } else {
    // Only deny/clear server requests belonging to the session being closed (never other background sessions).
    clearServerRequests(true, sid);
    rpc('session.close', { session_id: sid }).catch(() => {});
  }
}

function adoptBgSession(sid) {
  const bg = state.bgSessions.get(sid);
  if (!bg) return;
  clearTimeout(bg.closeTimer);
  state.bgSessions.delete(sid);
}

function handleBgSessionEvent(sid, type, payload) {
  const bg = state.bgSessions.get(sid);
  if (type === 'message.complete' || type === 'error') {
    bg.done = true;
    clearServerRequests(false, sid);
    const title = state.sessions.find((s) => s.id === bg.storedId)?.title || 'Background session';
    showToast(type === 'error' ? `${title}: error` : `✓ ${title} finished`, 3000);
    scheduleSessionsReload();
    // The host persists the final row a beat after message.complete — poll again so the unread dot lands.
    setTimeout(scheduleSessionsReload, 2500);
    clearTimeout(bg.closeTimer);
    // Release the runtime once it's idle; a server-queued follow-up restarts streaming and cancels this.
    bg.closeTimer = setTimeout(() => {
      if (!state.bgSessions.has(sid) || state.activeSessionId === sid) return;
      state.bgSessions.delete(sid);
      if (state.connected) rpc('session.close', { session_id: sid }).catch(() => {});
    }, 15000);
  } else if (type === 'message.start' || type === 'message.delta' || type === 'tool.start') {
    if (bg.done) { bg.done = false; scheduleSessionsReload(); }
    clearTimeout(bg.closeTimer);
    bg.closeTimer = null;
  }
}

let sessionsReloadTimer = null;
function scheduleSessionsReload() {
  if (sessionsReloadTimer) return;
  sessionsReloadTimer = setTimeout(() => {
    sessionsReloadTimer = null;
    loadSessions().catch(() => {});
  }, 600);
}

function scheduleStreamRender() {
  if (state.streamRenderRaf) return;
  state.streamRenderRaf = requestAnimationFrame(() => {
    state.streamRenderRaf = null;
    if (!state.streamMsgEl) return;
    const bubble = state.streamMsgEl.querySelector('.msg-bubble');
    if (bubble) bubble.innerHTML = renderMarkdown(state.streamBuffer);
    state.streamMsgEl.dataset.rawText = state.streamBuffer;
    scrollChatToBottom(false);
  });
}

function handleGatewayEvent(ev) {
  const { type, session_id, payload } = ev;

  if (type === 'sessions.changed') {
    scheduleSessionsReload();
    return;
  }

  if (session_id && state.bgSessions.has(session_id) && session_id !== state.activeSessionId) {
    handleBgSessionEvent(session_id, type, payload);
    return;
  }

  if (session_id && state.activeSessionId && session_id !== state.activeSessionId) {
    return;
  }

  if (type === 'session.info' && payload?.model) {
    state.currentModel = payload.model;
    if (payload.provider) state.currentProvider = normalizeProviderSlug(payload.provider);
    updateModelPill();
    return;
  }

  // A turn we didn't start from this tab (server-drained queue, desktop, reattach) — show it live.
  if (!state.streamMsgEl && session_id && session_id === state.activeSessionId
      && ['message.start', 'thinking.delta', 'tool.start', 'message.delta'].includes(type)) {
    beginStreamBubble(session_id);
  }
  if (type === 'message.complete' && !state.streamMsgEl && session_id && session_id === state.activeSessionId) {
    const t = payload?.text || '';
    if (t.trim()) appendMessage('assistant', t, { model: payload?.usage?.model || state.currentModel });
    state.streaming = false;
    updateSendButtons();
    setTimeout(drainQueue, 0);
    return;
  }

  // Guard streaming events against stale/wrong session after session switch
  if (session_id && state.streamSessionId && session_id !== state.streamSessionId) {
    return;
  }

  if (type === 'thinking.delta' && state.streamMsgEl) {
    const thinkEl = state.streamMsgEl.querySelector('.thinking-line');
    const txt = (payload?.text || '').trim();
    if (txt) {
      thinkEl.textContent = txt;
      thinkEl.classList.remove('hidden');
    } else {
      thinkEl.classList.add('hidden');
    }
    return;
  }

  if (type === 'tool.start' && state.streamMsgEl) {
    const strip = state.streamMsgEl.querySelector('.tool-strip');
    const tid = payload?.tool_call_id || payload?.id || String(Math.random());
    const name = payload?.tool || payload?.name || 'tool';
    const preview = payload?.preview || payload?.summary || '';
    const pill = document.createElement('div');
    pill.className = 'tool-pill';
    pill.innerHTML = `<span class="dot"></span><span>${escapeHtml(name)}${preview ? ' · ' + escapeHtml(preview) : ''}</span>`;
    strip.appendChild(pill);
    state.streamTools.set(tid, pill);
    scrollChatToBottom(false);
    return;
  }

  if (type === 'tool.complete' && state.streamMsgEl) {
    const tid = payload?.tool_call_id || payload?.id;
    const pill = tid ? state.streamTools.get(tid) : null;
    if (pill) {
      pill.classList.add(payload?.error ? 'err' : 'done');
    }
    return;
  }

  if (type === 'message.delta' && state.streamMsgEl) {
    const thinkEl = state.streamMsgEl.querySelector('.thinking-line');
    thinkEl.classList.add('hidden');
    state.streamBuffer += payload?.text || '';
    scheduleStreamRender();
    return;
  }

  if (type === 'message.complete' && state.streamMsgEl) {
    if (state.streamRenderRaf) {
      cancelAnimationFrame(state.streamRenderRaf);
      state.streamRenderRaf = null;
    }
    // After a steer the fresh bubble holds only the redirected segment; prefer what streamed into it.
    const finalText = state.steeredThisTurn
      ? (state.streamBuffer || payload?.text || '')
      : (payload?.text || state.streamBuffer || '');
    const bubble = state.streamMsgEl.querySelector('.msg-bubble');
    bubble.innerHTML = renderMarkdown(finalText);
    state.streamMsgEl.dataset.rawText = finalText;
    state.streamMsgEl.querySelector('.thinking-line').classList.add('hidden');
    const usedModel = payload?.usage?.model || state.currentModel;
    state.streamMsgEl.querySelector('.msg-model-label').textContent = usedModel;

    state.streaming = false;
    state.streamSessionId = null;
    state.streamMsgEl = null;
    state.steeredThisTurn = false;
    updateSendButtons();
    scrollChatToBottom(false);

    if (state.voiceReadAloud && finalText.trim()) {
      speakText(finalText);
    }
    scheduleSessionsReload(); // refresh list + mark this turn as seen if we're looking at it
    setTimeout(drainQueue, 0);
    return;
  }

  if (type === 'error' || type === 'turn.interrupted' || type === 'session.interrupted' || type === 'message.aborted') {
    if (type === 'error') {
      finishStreamError(payload?.message || payload?.error || 'Agent error');
    } else {
      resetStream();
      setTimeout(drainQueue, 0);
    }
  }
}

function finishStreamError(errText) {
  if (state.streamRenderRaf) {
    cancelAnimationFrame(state.streamRenderRaf);
    state.streamRenderRaf = null;
  }
  if (state.streamMsgEl) {
    state.streamMsgEl.querySelector('.thinking-line')?.classList.add('hidden');
    const bubble = state.streamMsgEl.querySelector('.msg-bubble');
    bubble.innerHTML = `<p style="color:var(--err)">Error: ${escapeHtml(errText)}</p>`;
  } else {
    showToast('Error: ' + errText, 4000);
  }
  state.streaming = false;
  state.streamSessionId = null;
  state.streamMsgEl = null;
  updateSendButtons();
}

function sessionLabelForRuntimeId(runtimeSid) {
  if (!runtimeSid) return '';
  if (runtimeSid === state.activeSessionId) {
    const s = state.activeStoredId ? findSessionRow(state.activeStoredId) : null;
    return s?.title || s?.preview || 'Current chat';
  }
  const bg = state.bgSessions.get(runtimeSid);
  if (bg?.storedId) {
    const s = findSessionRow(bg.storedId);
    return s?.title || s?.preview || 'Background session';
  }
  return 'Other session';
}

function renderNextServerRequest() {
  const banner = $('action-banner');
  const next = state.serverRequests[0];
  if (!next) {
    banner.classList.add('hidden');
    return;
  }
  const { msg, ws } = next;
  const p = msg.params || {};
  const reqSid = p.session_id || next.sessionId || null;
  const sessionNote = reqSid && reqSid !== state.activeSessionId
    ? ` — ${escapeHtml(sessionLabelForRuntimeId(reqSid))}`
    : '';
  const queueNote = state.serverRequests.length > 1 ? ` (${state.serverRequests.length} pending)` : '';
  banner.innerHTML = `
    <div class="action-title">Approval Needed${sessionNote}${queueNote}</div>
    <div class="action-body">${escapeHtml(p.command || p.description || JSON.stringify(p))}</div>
    <div class="action-buttons">
      <button class="pill-btn primary" id="act-allow">Allow Once</button>
      <button class="pill-btn" id="act-session">Allow Session</button>
      <button class="pill-btn" id="act-deny">Deny</button>
    </div>
  `;
  banner.classList.remove('hidden');
  const respond = (choice) => {
    state.serverRequests.shift();
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { choice } }));
      }
    } catch {}
    renderNextServerRequest();
  };
  $('act-allow').onclick = () => respond('once');
  $('act-session').onclick = () => respond('session');
  $('act-deny').onclick = () => respond('deny');
}

function handleServerRequest(msg, ws) {
  const method = msg.method || '';
  if (method.includes('approval')) {
    const sessionId = msg.params?.session_id || state.activeSessionId || null;
    state.serverRequests.push({ msg, ws, sessionId });
    renderNextServerRequest();
    const isBg = sessionId && sessionId !== state.activeSessionId;
    const srcLabel = isBg ? sessionLabelForRuntimeId(sessionId) : '';
    showToast(srcLabel ? `${srcLabel} needs approval` : 'Approval needed', 3500);
    return;
  }
  // Never leave unhandled server->client requests hanging the agent
  try {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not supported on mobile client: ${method}` },
      }));
    }
  } catch {}
}

// Hermes 1.x fences busy-time controls (session.interrupt / steer / redirect) on the session's
// execution_generation: a missing or old one is refused `stale_generation`. Read it fresh from a
// lazy resume (same CAS read the TUI does) right before each control.
async function controlFence(sid) {
  const snap = await rpc('session.resume', { session_id: sid, lazy: true, omit_messages: true });
  if (!Number.isSafeInteger(snap?.execution_generation)) throw new Error('session generation unavailable');
  return { generation: snap.execution_generation, running: !!snap.running, supportsHold: 'queue_held' in (snap || {}) };
}
const isStaleGeneration = (e) => /stale_generation/.test(`${e?.message || ''} ${JSON.stringify(e?.data || {})}`);

async function interruptTurn() {
  const sid = state.streamSessionId || state.activeSessionId;
  if (!sid) return;
  state.stopRequested = true; // keep queued items, but don't auto-run them after a Stop
  renderQueue();
  try {
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const fence = await controlFence(sid);
      if (!fence.running) { res = { execution_state: 'idle' }; break; }
      try {
        // hold_queue: a person's Stop — host-queued prompts wait for the next send instead of auto-running.
        res = await rpc('session.interrupt', {
          session_id: sid,
          execution_generation: fence.generation,
          ...(fence.supportsHold ? { hold_queue: true } : {}),
        });
        break;
      } catch (e) {
        // The turn moved on between read and stop (next queued turn started): re-read once and stop that one.
        if (!isStaleGeneration(e) || attempt === 1) throw e;
      }
    }
    showToast(res?.execution_state && res.execution_state !== 'running' ? 'Stopped' : 'Interrupted');
    // Defensive fallback: if the gateway doesn't emit message.complete/error within 4s, unlock streaming UI.
    const snapSid = sid;
    const snapEl = state.streamMsgEl;
    setTimeout(() => {
      if (state.streaming && state.stopRequested && state.streamSessionId === snapSid && state.streamMsgEl === snapEl) {
        resetStream();
      }
    }, 4000);
  } catch (e) {
    showToast('Interrupt failed: ' + e.message);
  }
}

// ── Voice: Hermes STT (/api/audio/transcribe) + TTS (/api/audio/speak) ─
// Shared audio element unlocked on user gesture so iOS Safari allows TTS playback after streaming
const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
function getAudioPlayer() {
  if (!state.audioPlayer) {
    state.audioPlayer = new Audio();
    state.audioPlayer.playsInline = true;
  }
  return state.audioPlayer;
}
function unlockAudioPlayer() {
  try {
    const a = getAudioPlayer();
    if (!a.src || a.paused) {
      a.src = SILENT_WAV;
      a.play().then(() => { a.pause(); a.currentTime = 0; }).catch(() => {});
    }
  } catch {}
}

async function startRecording() {
  if (state.mediaStarting) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Microphone requires HTTPS (Tailscale Serve)');
    return;
  }
  state.mediaStarting = true;
  let stream = null;
  try {
    if (state.voiceReadAloud) unlockAudioPlayer();
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const preferredTypes = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
    const mimeType = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    state.mediaRecorder = recorder;
    state.mediaChunks = [];
    state.recordingCancelled = false;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) state.mediaChunks.push(e.data);
    };

    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      state.mediaRecorder = null;
      $('btn-mic').classList.remove('recording');
      if (state.recordingCancelled || state.mediaChunks.length === 0) {
        setRecordingBarMode('idle');
        return;
      }

      const blob = new Blob(state.mediaChunks, { type: recorder.mimeType || 'audio/mp4' });
      await transcribeBlob(blob);
    };

    recorder.start();
    setRecordingBarMode('recording');
    $('btn-mic').classList.add('recording');
  } catch (e) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    const reason = e?.name === 'NotAllowedError' ? 'Mic permission denied' : (e?.message || e?.name || 'Mic unavailable');
    showToast(reason, 3200);
  } finally {
    state.mediaStarting = false;
  }
}

let transcribeTimer = null;

function setRecordingBarMode(mode) {
  const bar = $('recording-bar');
  const dot = bar?.querySelector('.rec-dot');
  const spinner = bar?.querySelector('.rec-spinner');
  const cancelBtn = $('btn-rec-cancel');
  const stopBtn = $('btn-rec-stop');
  const micBtn = $('btn-mic');
  if (transcribeTimer) {
    clearInterval(transcribeTimer);
    transcribeTimer = null;
  }
  if (!bar) return;
  if (mode === 'idle') {
    bar.classList.add('hidden');
    bar.classList.remove('transcribing');
    dot?.classList.remove('hidden');
    spinner?.classList.add('hidden');
    cancelBtn?.classList.remove('hidden');
    stopBtn?.classList.remove('hidden');
    micBtn?.classList.remove('transcribing');
    if (micBtn) micBtn.disabled = false;
    return;
  }
  if (mode === 'recording') {
    bar.classList.remove('hidden', 'transcribing');
    dot?.classList.remove('hidden');
    spinner?.classList.add('hidden');
    cancelBtn?.classList.remove('hidden');
    stopBtn?.classList.remove('hidden');
    micBtn?.classList.remove('transcribing');
    if (micBtn) micBtn.disabled = false;
    $('rec-label').textContent = 'Listening…';
    return;
  }
  if (mode === 'transcribing') {
    const started = Date.now();
    bar.classList.remove('hidden');
    bar.classList.add('transcribing');
    dot?.classList.add('hidden');
    spinner?.classList.remove('hidden');
    cancelBtn?.classList.add('hidden');
    stopBtn?.classList.add('hidden');
    micBtn?.classList.add('transcribing');
    if (micBtn) micBtn.disabled = true;
    $('rec-label').textContent = 'Transcribing voice note…';
    transcribeTimer = setInterval(() => {
      const s = Math.max(1, Math.floor((Date.now() - started) / 1000));
      $('rec-label').textContent = `Transcribing voice note… (${s}s)`;
    }, 1000);
  }
}

function stopRecording(cancel = false) {
  state.recordingCancelled = cancel;
  if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
    state.mediaRecorder.stop();
  }
}

async function transcribeBlob(blob) {
  setRecordingBarMode('transcribing');
  try {
    const dataUrl = await fileToDataUrl(blob);
    const res = await fetch('/api/audio/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data_url: dataUrl, mime_type: blob.type || 'audio/mp4' }),
    });
    const text = await res.text();
    let d = {};
    try { d = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}`); }
    if (!res.ok || !d.transcript) {
      throw new Error(d.detail || d.error || 'No speech detected');
    }
    const input = $('prompt-input');
    input.value = (input.value ? input.value + ' ' : '') + d.transcript.trim();
    autoResizeInput();
    updateSendButtons();
    showToast('Transcribed', 1600);
    if (state.voiceReadAloud) {
      sendPrompt();
    }
  } catch (e) {
    showToast('Transcription failed: ' + e.message, 3500);
  } finally {
    setRecordingBarMode('idle');
  }
}

async function speakText(rawText) {
  const clean = String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' code block omitted. ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/meet\.google\.com\/\S+/gi, 'Google Meet link')
    .replace(/https?:\/\/[\w.-]*zoom\.us\/\S+/gi, 'Zoom link')
    .replace(/https?:\/\/\S+/gi, 'link')
    .replace(/[`*_#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2800);
  if (!clean) return;

  const seq = ++state.audioReqSeq;
  try {
    const audio = getAudioPlayer();
    audio.pause();
    const res = await fetch('/api/audio/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clean }),
    });
    const text = await res.text();
    let d = {};
    try { d = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}`); }
    if (seq !== state.audioReqSeq) return; // superseded by newer speakText call
    if (!res.ok || !d.data_url) throw new Error(d.detail || 'TTS failed');
    audio.src = d.data_url;
    await audio.play();
  } catch (e) {
    if (seq === state.audioReqSeq) {
      showToast('Voice playback failed: ' + e.message, 3000);
    }
  }
}

// ── MCP & Connections Repair ──────────────────────────────────────────
async function loadMcpServers() {
  const list = $('mcp-list');
  list.innerHTML = '<div class="mcp-meta">Loading MCP servers…</div>';
  try {
    const [mcpRes, voiceRes] = await Promise.all([
      fetch('/api/mcp/servers'),
      fetch('/api/audio/voice-config'),
    ]);
    const mcpData = await mcpRes.json();
    state.mcpServers = mcpData.servers || [];
    renderMcpList();

    if (voiceRes.ok) {
      const v = await voiceRes.json();
      $('voice-status-detail').textContent = `STT: ${v.stt?.mode || 'relay'} · TTS: ${v.tts?.mode || 'relay'} (Edge TTS)`;
    }
  } catch (e) {
    list.innerHTML = `<div class="mcp-result err">Failed to load: ${escapeHtml(e.message)}</div>`;
  }
}

function renderMcpList() {
  const list = $('mcp-list');
  list.innerHTML = '';
  for (const s of state.mcpServers) {
    const card = document.createElement('div');
    card.className = 'mcp-card';
    const isOAuth = s.auth === 'oauth' || s.transport === 'http';
    card.innerHTML = `
      <div class="mcp-card-top">
        <div>
          <div class="mcp-name">${escapeHtml(s.name)}</div>
          <div class="mcp-meta">${escapeHtml(s.transport || '')} · ${s.enabled ? 'Enabled' : 'Disabled'}${s.url ? ' · ' + escapeHtml(s.url) : ''}</div>
        </div>
      </div>
      <div class="mcp-actions">
        <button class="pill-btn" data-act="test">Test</button>
        ${isOAuth ? '<button class="pill-btn primary" data-act="auth">Re-authorize OAuth</button>' : ''}
        <button class="pill-btn" data-act="toggle">${s.enabled ? 'Disable' : 'Enable'}</button>
      </div>
      <div class="mcp-result hidden"></div>
    `;

    const resEl = card.querySelector('.mcp-result');
    card.querySelector('[data-act="test"]').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      resEl.className = 'mcp-result';
      resEl.textContent = 'Testing connection…';
      resEl.classList.remove('hidden');
      try {
        const r = await fetch(`/api/mcp/servers/${encodeURIComponent(s.name)}/test`, { method: 'POST' });
        const d = await r.json();
        const ok = r.ok && (d.ok || d.status === 'ok' || Array.isArray(d.tools));
        resEl.className = 'mcp-result ' + (ok ? 'ok' : 'err');
        const toolCount = Array.isArray(d.tools) ? d.tools.length : (d.tool_count ?? '');
        resEl.textContent = ok
          ? `Connected${toolCount !== '' ? ` (${toolCount} tools)` : ''}`
          : (d.detail || d.error || JSON.stringify(d));
      } catch (err) {
        resEl.className = 'mcp-result err';
        resEl.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });

    const authBtn = card.querySelector('[data-act="auth"]');
    if (authBtn) {
      authBtn.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true;
        resEl.className = 'mcp-result';
        resEl.textContent = 'Starting OAuth flow…';
        resEl.classList.remove('hidden');
        try {
          const r = await fetch(`/api/mcp/servers/${encodeURIComponent(s.name)}/auth`, { method: 'POST' });
          const d = await r.json();
          if (!r.ok) throw new Error(d.detail || d.error || `HTTP ${r.status}`);
          const authUrl = d.authorization_url || d.auth_url || d.url;
          if (authUrl) {
            let safeUrl = '';
            try {
              const parsed = new URL(authUrl);
              if (parsed.protocol === 'https:' || parsed.protocol === 'http:') safeUrl = parsed.toString();
            } catch {}
            if (!safeUrl) throw new Error('Invalid OAuth URL returned by server');
            resEl.className = 'mcp-result ok';
            resEl.innerHTML = `Opening OAuth… <a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">Tap here if Safari didn't open</a>`;
            window.open(safeUrl, '_blank', 'noopener,noreferrer');
            if (d.flow_id) pollOAuthFlow(d.flow_id, resEl);
          } else {
            resEl.className = 'mcp-result ok';
            resEl.textContent = d.status || 'Authorized';
          }
        } catch (err) {
          resEl.className = 'mcp-result err';
          resEl.textContent = err.message;
        } finally {
          btn.disabled = false;
        }
      });
    }

    card.querySelector('[data-act="toggle"]').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        await fetch(`/api/mcp/servers/${encodeURIComponent(s.name)}/enabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !s.enabled }),
        });
        await loadMcpServers();
      } catch (err) {
        showToast('Toggle failed: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    list.appendChild(card);
  }
}

async function pollOAuthFlow(flowId, resEl) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const r = await fetch(`/api/mcp/oauth/flows/${encodeURIComponent(flowId)}`);
      if (!r.ok) return;
      const d = await r.json();
      if (d.status === 'completed' || d.status === 'success') {
        resEl.className = 'mcp-result ok';
        resEl.textContent = `Authorized! (${(d.tools || []).length} tools ready)`;
        return;
      }
      if (d.status === 'error' || d.status === 'cancelled') {
        resEl.className = 'mcp-result err';
        resEl.textContent = d.error || d.status;
        return;
      }
    } catch { return; }
  }
}

// ── UI Wiring ─────────────────────────────────────────────────────────
function openDrawer() {
  renderSessionList();
  renderProjectLists();
  $('drawer-backdrop').classList.remove('hidden');
  $('drawer').classList.remove('hidden');
  if (state.connected) scheduleSessionsReload();
}

function openSheet(id) {
  $('sheet-backdrop').classList.remove('hidden');
  $(id).classList.remove('hidden');
}

function closeOverlays() {
  $('drawer-backdrop').classList.add('hidden');
  $('drawer').classList.add('hidden');
  $('sheet-backdrop').classList.add('hidden');
  $('model-sheet').classList.add('hidden');
  $('mcp-sheet').classList.add('hidden');
  $('feedback-sheet').classList.add('hidden');
  $('status-sheet').classList.add('hidden');
  stopStatusPoll();
  if (location.pathname === '/status') {
    try { history.replaceState(null, '', '/'); } catch {}
  }
  $('inbox-sheet').classList.add('hidden');
  $('inbox-detail').classList.add('hidden');
  $('inbox-reply-input').blur();
  inbox.detailId = null;
  inbox.detailItem = null;
}

// ── Chat Status board (/status) ───────────────────────────────────────
const chatStatus = {
  filter: 'all', // all | active | waiting | done
  query: '',
  showAllDone: false,
  activeMap: new Map(), // storedId / session_key -> live item from session.active_list
  updatedAt: 0,
  pollTimer: null,
  loading: false,
};

const STATUS_TAG_PALETTE = [
  { bg: 'rgba(59, 130, 246, 0.14)', fg: '#2563EB' },
  { bg: 'rgba(16, 185, 129, 0.14)', fg: '#059669' },
  { bg: 'rgba(245, 158, 11, 0.16)', fg: '#B45309' },
  { bg: 'rgba(139, 92, 246, 0.14)', fg: '#7C3AED' },
  { bg: 'rgba(236, 72, 153, 0.14)', fg: '#BE185D' },
  { bg: 'rgba(20, 184, 166, 0.15)', fg: '#0F766E' },
  { bg: 'rgba(234, 88, 12, 0.14)', fg: '#C2410C' },
  { bg: 'rgba(99, 102, 241, 0.14)', fg: '#4338CA' },
];

function projectTagStyle(name) {
  const s = String(name || 'General');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const c = STATUS_TAG_PALETTE[Math.abs(h) % STATUS_TAG_PALETTE.length];
  return `background:${c.bg};color:${c.fg}`;
}

function compactAge(ts) {
  const n = Number(ts || 0);
  if (!n) return '';
  const ms = n > 1e12 ? n : n * 1000;
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const h = Math.floor(diffMin / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 14) return `${d}d`;
  return `${Math.floor(d / 7)}w`;
}

function fallbackProjectName(s) {
  const cwd = String(s?.cwd || '').replace(/\/+$/, '');
  if (!cwd) return 'General';
  const parts = cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] || 'General';
}

function isStatusOpen() {
  const el = $('status-sheet');
  return Boolean(el && !el.classList.contains('hidden'));
}

function stopStatusPoll() {
  if (chatStatus.pollTimer) {
    clearInterval(chatStatus.pollTimer);
    chatStatus.pollTimer = null;
  }
}

function startStatusPoll() {
  stopStatusPoll();
  chatStatus.pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && isStatusOpen() && state.connected) {
      refreshChatStatus({ silent: true });
    }
  }, 5000);
}

function updateStatusBadge(waitingCount, workingCount) {
  const btn = $('btn-status');
  if (!btn) return;
  const n = waitingCount + workingCount;
  let badge = btn.querySelector('.menu-badge');
  if (n > 0) {
    if (!badge) { badge = document.createElement('span'); badge.className = 'menu-badge'; btn.appendChild(badge); }
    badge.textContent = n > 9 ? '9+' : String(n);
    badge.style.background = waitingCount > 0 ? 'var(--warn)' : '';
  } else if (badge) {
    badge.remove();
  }
}

async function refreshChatStatus({ silent = false } = {}) {
  if (chatStatus.loading) return;
  chatStatus.loading = true;
  try {
    const [activeRes] = await Promise.all([
      state.connected ? rpc('session.active_list', {}).catch(() => ({ sessions: [] })) : Promise.resolve({ sessions: [] }),
      silent ? loadSessions().catch(() => {}) : Promise.all([
        state.projects.length ? Promise.resolve() : (state.connected ? loadProjects().catch(() => {}) : Promise.resolve()),
        loadSessions().catch(() => {}),
      ]),
    ]);
    const map = new Map();
    for (const item of (activeRes?.sessions || [])) {
      if (item.session_key) map.set(item.session_key, item);
      if (item.id) map.set(item.id, item);
    }
    chatStatus.activeMap = map;
    chatStatus.updatedAt = Date.now();
    renderChatStatus();
  } finally {
    chatStatus.loading = false;
  }
}

function computeStatusRows() {
  const byId = new Map(state.projects.map((p) => [p.id, p]));
  const seen = new Set();
  const rows = [];

  const addRow = (s, live) => {
    const id = s?.id || live?.session_key || live?.id;
    if (!id || seen.has(id)) return;
    seen.add(id);

    const proj = (s?.project_id && byId.get(s.project_id)) || (s ? projectForSession(s) : null);
    const projectName = proj?.name || fallbackProjectName(s);

    const liveStatus = live?.status || (isSessionRunning(id) ? 'working' : null);
    const hasPendingReq = state.serverRequests.some((r) => {
      const sid = r.params?.session_id;
      if (!sid) return false;
      if (sid === state.activeSessionId && id === state.activeStoredId) return true;
      const bg = state.bgSessions.get(sid);
      return bg && bg.storedId === id;
    });

    let bucket = 'done';
    if (liveStatus === 'waiting' || hasPendingReq) bucket = 'waiting';
    else if (liveStatus === 'working' || liveStatus === 'starting') bucket = 'working';
    else if (s?.is_active && s?.last_activity_description) bucket = 'working';

    const title = String(s?.title || live?.title || s?.preview || live?.preview || id).trim() || id;
    const lastActive = Math.max(
      Number(s?.last_active || s?.started_at || 0),
      Number(live?.last_active || live?.started_at || 0),
    );
    const sub = bucket === 'waiting'
      ? 'Waiting for your input'
      : bucket === 'working'
        ? (s?.last_activity_description || live?.preview || 'Working…')
        : '';

    rows.push({ id, title, projectName, bucket, liveStatus, lastActive, sub });
  };

  for (const s of state.sessions) {
    const live = chatStatus.activeMap.get(s.id) || chatStatus.activeMap.get(s.session_key) || null;
    addRow(s, live);
  }
  for (const live of chatStatus.activeMap.values()) {
    const key = live.session_key || live.id;
    if (!seen.has(key)) addRow(null, live);
  }

  const byRecent = (a, b) => b.lastActive - a.lastActive;
  const allWaiting = rows.filter((r) => r.bucket === 'waiting').sort(byRecent);
  const allWorking = rows.filter((r) => r.bucket === 'working').sort(byRecent);
  const allDone = rows.filter((r) => r.bucket === 'done').sort(byRecent);
  updateStatusBadge(allWaiting.length, allWorking.length);

  const q = chatStatus.query.trim().toLowerCase();
  const match = (r) => !q || r.title.toLowerCase().includes(q) || r.projectName.toLowerCase().includes(q) || r.sub.toLowerCase().includes(q);
  return {
    waiting: allWaiting.filter(match),
    working: allWorking.filter(match),
    done: allDone.filter(match),
  };
}

function renderChatStatus() {
  const { waiting, working, done } = computeStatusRows();
  if (!isStatusOpen()) return;

  const upd = $('status-updated');
  if (upd && chatStatus.updatedAt) {
    const d = new Date(chatStatus.updatedAt);
    upd.textContent = `updated ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  const counts = {
    all: waiting.length + working.length + done.length,
    active: waiting.length + working.length,
    waiting: waiting.length,
    done: done.length,
  };
  document.querySelectorAll('#status-tabs .status-chip').forEach((btn) => {
    const f = btn.dataset.filter;
    const isSel = f === chatStatus.filter;
    btn.classList.toggle('active', isSel);
    btn.setAttribute('aria-selected', String(isSel));
    const labels = { all: 'All', active: 'Active', waiting: 'Waiting', done: 'Done' };
    btn.textContent = `${labels[f]} ${counts[f]}`;
  });

  const body = $('status-body');
  if (!body) return;
  body.innerHTML = '';

  const renderSection = (title, kind, items, emptyMsg) => {
    if (items.length === 0 && !emptyMsg) return;
    const sec = document.createElement('div');
    sec.className = 'status-section';
    const head = document.createElement('div');
    head.className = `status-section-head ${kind}`;
    head.innerHTML = `<span>${escapeHtml(title)}</span><span class="status-count">${items.length}</span>`;
    sec.appendChild(head);

    if (items.length === 0) {
      const em = document.createElement('div');
      em.className = 'status-empty';
      em.textContent = emptyMsg;
      sec.appendChild(em);
      body.appendChild(sec);
      return;
    }

    const list = document.createElement('div');
    list.className = 'status-list';
    for (const r of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'status-row' + (state.activeStoredId === r.id ? ' active-chat' : '');
      const pillLabel = r.bucket === 'waiting'
        ? 'Waiting'
        : r.bucket === 'working'
          ? (r.liveStatus === 'starting' ? 'Starting' : 'Working')
          : 'Done';
      const age = compactAge(r.lastActive);
      btn.innerHTML = `
        <span class="status-proj" style="${projectTagStyle(r.projectName)}" title="${escapeHtml(r.projectName)}">${escapeHtml(r.projectName)}</span>
        <div class="status-main">
          <div class="status-title">${escapeHtml(r.title)}</div>
          ${r.sub ? `<div class="status-sub">${escapeHtml(r.sub)}</div>` : ''}
        </div>
        <div class="status-right">
          <span class="status-pill ${r.bucket}"><span class="status-pill-dot"></span>${pillLabel}</span>
          ${age ? `<span class="status-age">${escapeHtml(age)}</span>` : ''}
        </div>`;
      btn.addEventListener('click', () => {
        closeOverlays();
        resumeSession(r.id);
      });
      list.appendChild(btn);
    }
    sec.appendChild(list);
    body.appendChild(sec);
  };

  const f = chatStatus.filter;
  if (counts.all === 0) {
    body.innerHTML = `<div class="status-empty">${chatStatus.query ? 'No matching chats.' : 'No sessions yet.'}</div>`;
    return;
  }

  if (f === 'all' || f === 'active' || f === 'waiting') {
    renderSection('Waiting for input', 'waiting', waiting, f === 'waiting' ? 'Nothing waiting on you.' : '');
  }
  if (f === 'all' || f === 'active') {
    renderSection('Working on now', 'working', working, f === 'active' && waiting.length === 0 ? 'No active runs.' : '');
  }
  if (f === 'all' || f === 'done') {
    const DONE_CAP = 40;
    const shown = chatStatus.showAllDone ? done : done.slice(0, DONE_CAP);
    renderSection('Done', 'done', shown, f === 'done' ? 'No completed chats.' : '');
    if (done.length > DONE_CAP && !chatStatus.showAllDone) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'status-more-btn';
      more.textContent = `Show all ${done.length} done chats`;
      more.onclick = () => { chatStatus.showAllDone = true; renderChatStatus(); };
      body.appendChild(more);
    }
  }
}

function openChatStatus({ pushUrl = true } = {}) {
  closeOverlays();
  $('status-sheet').classList.remove('hidden');
  if (pushUrl && location.pathname !== '/status') {
    try { history.replaceState(null, '', '/status'); } catch {}
  }
  renderChatStatus();
  refreshChatStatus();
  startStatusPoll();
}

// ── Inbox: Signal & native Inbox deliveries with live daily-note checkboxes ──
const inbox = {
  view: 'inbox', items: [], unread: 0, loading: false, pollTimer: null,
  reqSeq: 0, detailId: null, detailItem: null, nativeByItem: new Map(),
};
const NATIVE_INBOX_MATCH_MS = 5 * 60 * 1000;

// Match gateway inbox.list rows to local cron-output items by job_id + closest timestamp (<= 5 min).
function matchNativeInboxItems(items, nativeItems) {
  const matched = new Map();
  if (!Array.isArray(items) || !Array.isArray(nativeItems) || !items.length || !nativeItems.length) return matched;
  const byJob = new Map();
  for (const n of nativeItems) {
    if (!n?.job_id || !n?.session_id) continue;
    if (!byJob.has(n.job_id)) byJob.set(n.job_id, []);
    byJob.get(n.job_id).push(n);
  }
  const pairs = [];
  for (const item of items) {
    const cands = byJob.get(item.job_id);
    if (!cands) continue;
    for (const n of cands) {
      const deliveredMs = Number(n.delivered_at || 0) * 1000;
      const diff = Math.abs(Number(item.ts || 0) - deliveredMs);
      if (diff <= NATIVE_INBOX_MATCH_MS) pairs.push({ itemId: item.id, native: n, diff });
    }
  }
  pairs.sort((a, b) => a.diff - b.diff);
  const usedSessions = new Set();
  for (const p of pairs) {
    if (matched.has(p.itemId) || usedSessions.has(p.native.session_id)) continue;
    matched.set(p.itemId, p.native);
    usedSessions.add(p.native.session_id);
  }
  return matched;
}

function inboxTimeLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function updateInboxBadge(n) {
  inbox.unread = n;
  const btn = $('btn-inbox');
  if (!btn) return;
  let badge = btn.querySelector('.menu-badge');
  if (n > 0) {
    if (!badge) { badge = document.createElement('span'); badge.className = 'menu-badge'; btn.appendChild(badge); }
    badge.textContent = n > 9 ? '9+' : String(n);
  } else if (badge) badge.remove();
}

async function loadInbox(view = inbox.view, { fromPoll = false } = {}) {
  const seq = ++inbox.reqSeq;
  inbox.loading = true;
  try {
    const nativePromise = (state.ws && state.ws.readyState === WebSocket.OPEN)
      ? rpc('inbox.list', { limit: 200 }).catch(() => null)
      : Promise.resolve(null);
    const [r, nativeRes] = await Promise.all([
      fetch(`/api/mobile/inbox?view=${view}`, { cache: 'no-store' }),
      nativePromise,
    ]);
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.error || `HTTP ${r.status}`);
    if (seq !== inbox.reqSeq || view !== inbox.view) return;
    if (d.items?.[0]?.vault) setObsidianVault(d.items[0].vault);
    const items = d.items || [];
    let unread = d.unread || 0;
    if (Array.isArray(nativeRes?.items)) {
      const matched = matchNativeInboxItems(items, nativeRes.items);
      const syncedReadIds = [];
      for (const item of items) {
        const n = matched.get(item.id);
        if (!n) continue;
        inbox.nativeByItem.set(item.id, n);
        item.native_session_id = n.session_id;
        // If read on Desktop or official Hermes Mobile, mirror read state here.
        if (n.unread === false && !item.read) {
          item.read = true;
          if (!item.done) unread = Math.max(0, unread - 1);
          syncedReadIds.push(item.id);
        }
      }
      if (syncedReadIds.length) {
        fetch('/api/mobile/inbox/mark', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: syncedReadIds, read: true }),
        }).catch(() => {});
      }
    }
    inbox.items = items;
    updateInboxBadge(unread);
    if (inbox.detailId) {
      const fresh = inbox.items.find((x) => x.id === inbox.detailId);
      if (fresh) {
        inbox.detailItem = fresh;
        syncInboxDoneButton(fresh);
      }
    }
    // The list is its own page; the open message (if any) lives on a separate page, so re-rendering is safe.
    if (!$('inbox-sheet').classList.contains('hidden')) renderInbox();
  } catch (e) {
    if (seq === inbox.reqSeq && !$('inbox-sheet').classList.contains('hidden')) {
      $('inbox-status').textContent = 'Couldn’t load inbox: ' + e.message;
    }
  } finally {
    if (seq === inbox.reqSeq) inbox.loading = false;
  }
}

async function inboxMark(ids, flags) {
  const r = await fetch('/api/mobile/inbox/mark', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, ...flags }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  // Mirror read state to gateway native Inbox (Desktop & official Hermes Mobile).
  if (typeof flags.read === 'boolean' && state.ws && state.ws.readyState === WebSocket.OPEN) {
    for (const id of ids) {
      const n = inbox.nativeByItem.get(id);
      if (n?.session_id) {
        rpc('inbox.read', { session_id: n.session_id, read: flags.read }).catch(() => {});
      }
    }
  }
}

// ── Reply prompts → tap targets ──
// Cron messages end with asks like `Reply "more on 2, 5" for threads`, `say "fix the links"`,
// `say the word and I'll repoint them`, `Reply here to add, drop, reword, or check items`.
// Returns null, or { pick: { numbers, prefix } } (multi-select item numbers),
// or { buttons: [{ label, text, fill }] } (fill = put text in the reply box instead of sending).
// Only asks aimed at Hermes count: "reply yes to Dennis" / "reply to Thibaut" are about other people.
function inboxReplyActions(line, body) {
  const plain = String(line).replace(/<!--[\s\S]*?-->/g, '').replace(/[*_`]/g, '').trim();
  if (!plain || plain.length > 400) return null;
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const clip = (s, n = 34) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

  // Text right after a match that hands the reply to a person ("… to Dennis") → not for Hermes.
  const toPerson = (m) => /^[^.;:!?]*?\bto\s+[A-Z]/.test(plain.slice(m.index + m[0].length));

  // 1) Reply "more on 2, 5" … / Reply 2 for more → choose item numbers
  const num = plain.match(/\breply\s+(?:with\s+)?["“']?([a-z][a-z ]*?)?\s*\d{1,2}(?:\s*(?:,|and|&|or)\s*\d{1,2})*["”']?(?=\s|[.,;:!?]|$)/i);
  if (num && !toPerson(num)) {
    const numbers = [...new Set([...String(body).matchAll(/^\s*(\d{1,2})[.)]\s+\S/gm)].map((x) => Number(x[1])))]
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
    if (numbers.length) return { pick: { numbers, prefix: (num[1] || '').trim().toLowerCase() } };
  }

  const buttons = [];
  const add = (label, text, fill = false) => {
    if (!buttons.some((b) => b.text === text)) buttons.push({ label: clip(label), text, fill });
  };

  // 2) Quoted phrases after reply/say/respond/type: say "fix the links", reply "yes" or "no"
  const quoted = plain.match(/\b(?:reply|say|respond|type|text)\b(?:\s+(?:with|back))?\s+((?:["“][^"”]{1,60}["”](?:\s*(?:,|or|\/)\s*)?)+)/i);
  if (quoted && !toPerson(quoted)) {
    for (const q of quoted[1].matchAll(/["“]([^"”]{1,60})["”]/g)) add(cap(q[1].trim()), q[1].trim());
  }

  // 3) Bare yes/no: "reply yes or no", "reply Y/N" (not "reply yes to Dennis")
  const yn = plain.match(/\breply\s+(yes|no|y|n)\b(?:\s*(?:\/|or)\s*(yes|no|y|n)\b)?/i);
  if (yn && !toPerson(yn)) {
    for (const w of [yn[1], yn[2]].filter(Boolean)) {
      const yes = /^y/i.test(w);
      add(yes ? 'Yes' : 'No', yes ? 'Yes' : 'No');
    }
  }

  // 4) "say the word (and I'll X)" → one-tap yes
  const word = plain.match(/\bsay the word\b(?:\s*(?:,|—|-)?\s*and\s+I(?:['’]ll| will)\s+([^.;!?—,()]+))?/i);
  if (word) {
    const act = (word[1] || '').trim();
    add(act ? `Yes — ${act}` : 'Yes, do it', act ? `Yes, go ahead and ${act}.` : `Yes, go ahead: ${plain}`);
  }

  // 5) "Reply here to add, drop, reword, or check items" → verbs that prefill the reply box
  const here = plain.match(/\breply\s+here\s+to\s+([a-z ,/]+?)(?:\s+(?:items?|them|it|this))?(?=[.;:!?]|$)/i);
  if (here) {
    const verbs = here[1].split(/\s*(?:,|\/|\bor\b|\band\b)\s*/).map((v) => v.trim()).filter((v) => /^[a-z]{2,12}$/i.test(v));
    for (const v of verbs) add(cap(v), `${cap(v)}: `, true);
  }

  return buttons.length ? { buttons } : null;
}

function inboxActionsEl(actions) {
  const bar = document.createElement('div');
  bar.className = 'inbox-actions';
  if (actions.pick) {
    const { numbers, prefix } = actions.pick;
    const chosen = new Set();
    const go = document.createElement('button');
    go.className = 'inbox-act primary go';
    go.disabled = true;
    const label = () => {
      const list = [...chosen].sort((a, b) => a - b).join(', ');
      return prefix ? `${prefix} ${list}` : list;
    };
    const sync = () => {
      go.disabled = chosen.size === 0;
      go.textContent = chosen.size ? `Send “${label()}”` : (prefix ? `Pick items for “${prefix}”` : 'Pick items');
    };
    for (const n of numbers) {
      const b = document.createElement('button');
      b.className = 'inbox-act chip';
      b.textContent = String(n);
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => {
        if (chosen.has(n)) chosen.delete(n); else chosen.add(n);
        b.classList.toggle('on', chosen.has(n));
        b.setAttribute('aria-pressed', String(chosen.has(n)));
        sync();
      });
      bar.appendChild(b);
    }
    go.addEventListener('click', () => { if (chosen.size) sendInboxReply(label()); });
    sync();
    bar.appendChild(go);
    return bar;
  }
  for (const a of actions.buttons) {
    const b = document.createElement('button');
    b.className = 'inbox-act' + (a.fill ? '' : ' primary');
    b.textContent = a.fill ? `${a.label}…` : a.label;
    b.title = a.fill ? `Start a reply: ${a.text}` : `Send “${a.text}”`;
    b.addEventListener('click', () => {
      if (!a.fill) { sendInboxReply(a.text); return; }
      const ta = $('inbox-reply-input');
      ta.value = a.text;
      autoResizeInboxReply();
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    });
    bar.appendChild(b);
  }
  return bar;
}

// Render a message body: markdown for prose, real checkboxes for task lines, reply prompts as buttons.
function inboxBodyEl(item) {
  const wrap = document.createElement('div');
  wrap.className = 'inbox-body md';
  const taskByLine = new Map(item.tasks.map((t) => [t.line, t]));
  // Machine-only lines (e.g. `<!-- xsignal-map: … -->`) stay in item.body for replies but aren't shown.
  const lines = item.body.split('\n').map((l) => l.replace(/<!--[\s\S]*?-->/g, ''));
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown(buf.join('\n'));
    wrap.appendChild(div);
    buf = [];
  };
  lines.forEach((line, i) => {
    const task = taskByLine.get(i);
    if (!task) {
      buf.push(line);
      const actions = inboxReplyActions(line, item.body);
      if (actions) {
        flush();
        wrap.appendChild(inboxActionsEl(actions));
      }
      return;
    }
    flush();
    const text = line
      .replace(/^\s*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .trim();
    // Use a div row instead of wrapping links in <label>, so tapping an <a> never toggles the checkbox.
    const row = document.createElement('div');
    row.className = 'inbox-task' + (task.checked ? ' checked' : '');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!task.checked;
    const span = document.createElement('span');
    span.className = 'inbox-task-text';
    // Plain "— Meeting Title" suffix → link to the meeting note when the server resolved it uniquely.
    let taskMd = text;
    if (task.meeting?.target && !/\[\[/.test(text)) {
      const suffix = new RegExp(`\\s[—–]\\s+${task.meeting.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
      taskMd = text.replace(suffix, ` — [[${task.meeting.target}|${task.meeting.title}]]`);
    }
    span.innerHTML = renderMarkdown(taskMd).replace(/^<p>|<\/p>$/g, '');
    const tag = document.createElement(task.source === 'vault' ? 'a' : 'span');
    tag.className = 'inbox-task-src';
    if (task.source === 'vault') {
      const ref = task.refs[task.refs.length - 1];
      tag.textContent = ref.date ? `note ${ref.date.slice(5)}` : 'daily note';
      tag.title = `Open ${ref.file} in Obsidian`;
      tag.href = obsidianUrl(ref.file);
      tag.classList.add('obsidian-link');
    } else {
      tag.textContent = 'here only';
      tag.title = 'Not found in a daily note — tracked in the app only';
    }
    row.addEventListener('click', (e) => {
      if (e.target.closest('a') || e.target === box) return;
      if (!box.disabled) box.click();
    });
    box.addEventListener('change', async () => {
      const want = box.checked;
      row.classList.toggle('checked', want);
      box.disabled = true;
      try {
        const r = await fetch('/api/mobile/inbox/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: item.id, line: i, checked: want }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        task.checked = want;
        const listTask = inbox.items.find((x) => x.id === item.id)?.tasks?.find((t) => t.line === task.line);
        if (listTask) listTask.checked = want;
        if (navigator.vibrate) navigator.vibrate(8);
        if (d.source === 'vault') showToast(`${want ? '✓ Checked' : 'Unchecked'} in ${d.file.replace('daily-notes/', '').replace('.md', '')}`, 1400);
        updateInboxCardProgress(item);
      } catch (e) {
        box.checked = !want;
        row.classList.toggle('checked', !want);
        showToast('Couldn’t update: ' + e.message, 3000);
      } finally {
        box.disabled = false;
      }
    });
    row.append(box, span, tag);
    wrap.appendChild(row);
  });
  flush();
  return wrap;
}

function updateInboxCardProgress(item) {
  const total = item.tasks.length;
  const done = item.tasks.filter((t) => t.checked).length;
  const card = document.querySelector(`.inbox-card[data-id="${CSS.escape(item.id)}"]`);
  for (const el of [card?.querySelector('.inbox-progress'), inbox.detailId === item.id ? $('inbox-detail-progress') : null]) {
    if (!el) continue;
    el.textContent = total ? `${done}/${total}` : '';
    el.classList.toggle('complete', total > 0 && done === total);
  }
}

function renderInbox() {
  const list = $('inbox-list');
  const prevScroll = list.scrollTop;
  list.innerHTML = '';
  $('inbox-tab-inbox').classList.toggle('active', inbox.view === 'inbox');
  $('inbox-tab-done').classList.toggle('active', inbox.view === 'done');
  $('inbox-tab-inbox').setAttribute('aria-selected', String(inbox.view === 'inbox'));
  $('inbox-tab-done').setAttribute('aria-selected', String(inbox.view === 'done'));
  const items = inbox.items;
  $('inbox-status').textContent = inbox.view === 'inbox'
    ? (items.length ? `${inbox.unread} new · ${items.length} in inbox · tap to open, swipe or ✓ to mark done` : '')
    : (items.length ? `${items.length} done` : '');
  if (!items.length) {
    list.innerHTML = `<div class="inbox-empty">${inbox.view === 'inbox' ? 'Inbox zero. 🎉' : 'Nothing archived yet.'}</div>`;
    return;
  }
  let lastDay = '';
  for (const item of items) {
    const day = new Date(item.ts).toDateString();
    if (day !== lastDay) {
      lastDay = day;
      const h = document.createElement('div');
      h.className = 'inbox-day';
      const today = new Date().toDateString();
      h.textContent = day === today ? 'Today' : new Date(item.ts).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
      list.appendChild(h);
    }
    const unread = !item.read && !item.done;
    const card = document.createElement('article');
    card.className = 'inbox-card' + (unread ? ' unread' : '');
    card.dataset.id = item.id;
    const total = item.tasks.length;
    const done = item.tasks.filter((t) => t.checked).length;
    const preview = item.body.replace(/<!--[\s\S]*?-->/g, '').replace(/[#*_`>|\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
    card.innerHTML = `
      <div class="inbox-card-head">
        ${unread ? '<span class="sess-dot unread"></span>' : ''}
        <div class="inbox-card-title">${escapeHtml(item.job_name)}</div>
        <span class="inbox-progress${total && done === total ? ' complete' : ''}">${total ? `${done}/${total}` : ''}</span>
        <span class="inbox-time">${escapeHtml(inboxTimeLabel(item.ts))}</span>
        <button class="inbox-archive" aria-label="${item.done ? 'Move to inbox' : 'Mark done'}" title="${item.done ? 'Move to inbox' : 'Mark done'}">${item.done ? '↩' : '✓'}</button>
      </div>
      <div class="inbox-preview">${escapeHtml(preview)}</div>`;
    card.addEventListener('click', (e) => {
      if (e.target.closest('.inbox-archive') || card.dataset.swiped === '1') return;
      openInboxDetail(item);
    });
    card.querySelector('.inbox-archive').addEventListener('click', (e) => {
      e.stopPropagation();
      archiveInboxItem(item, card);
    });
    attachSwipeToArchive(card, () => archiveInboxItem(item, card));
    list.appendChild(card);
  }
  list.scrollTop = prevScroll;
}

async function archiveInboxItem(item, card) {
  const toDone = !item.done;
  card.classList.add('leaving');
  try {
    await inboxMark([item.id], { done: toDone, read: true });
    setTimeout(() => {
      inbox.items = inbox.items.filter((x) => x.id !== item.id);
      if (!item.read && toDone) updateInboxBadge(Math.max(0, inbox.unread - 1));
      renderInbox();
    }, 180);
    showToast(toDone ? 'Done' : 'Moved to inbox', 1200);
  } catch (e) {
    card.classList.remove('leaving');
    showToast('Couldn’t update: ' + e.message, 2500);
  }
}

// Superhuman-style: swipe a card left or right past 90px to archive it.
function attachSwipeToArchive(card, onArchive) {
  let x0 = 0, y0 = 0, dx = 0, active = false, decided = false;
  card.addEventListener('touchstart', (e) => {
    if (e.target.closest('input, a, button, .inbox-body')) return;
    const t = e.touches[0];
    x0 = t.clientX; y0 = t.clientY; dx = 0; active = true; decided = false;
  }, { passive: true });
  card.addEventListener('touchmove', (e) => {
    if (!active) return;
    const t = e.touches[0];
    const mx = t.clientX - x0, my = t.clientY - y0;
    if (!decided) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      decided = true;
      if (Math.abs(my) > Math.abs(mx)) { active = false; return; } // vertical scroll wins
    }
    dx = mx;
    card.style.transform = `translateX(${dx}px)`;
    card.classList.toggle('swipe-ready', Math.abs(dx) > 90);
  }, { passive: true });
  const end = () => {
    if (!active) return;
    active = false;
    card.style.transform = '';
    card.classList.remove('swipe-ready');
    if (Math.abs(dx) > 12) {
      card.dataset.swiped = '1';
      setTimeout(() => { delete card.dataset.swiped; }, 350);
    }
    if (Math.abs(dx) > 90) onArchive();
  };
  card.addEventListener('touchend', end);
  card.addEventListener('touchcancel', end);
}

function openInbox() {
  closeOverlays();
  $('inbox-sheet').classList.remove('hidden');
  $('inbox-status').textContent = 'Loading…';
  if (!inbox.items.length) $('inbox-list').innerHTML = '';
  else renderInbox();
  loadInbox();
}

// Full-screen message view: body scrolls; header + footer (Inbox / Done / reply) stay pinned.
function openInboxDetail(item) {
  inbox.detailId = item.id;
  inbox.detailItem = item;
  $('inbox-detail-title').textContent = item.job_name;
  $('inbox-detail-time').textContent = new Date(item.ts).toLocaleString([], {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const scroll = $('inbox-detail-scroll');
  scroll.innerHTML = '';
  scroll.appendChild(inboxBodyEl(item));
  scroll.scrollTop = 0;
  updateInboxCardProgress(item);
  syncInboxDoneButton(item);
  $('inbox-reply-input').value = '';
  $('inbox-detail').classList.remove('hidden');
  autoResizeInboxReply(); // measure after the page is visible, or scrollHeight is 0
  if (!item.read && !item.done) {
    item.read = true;
    const card = document.querySelector(`.inbox-card[data-id="${CSS.escape(item.id)}"]`);
    card?.classList.remove('unread');
    card?.querySelector('.sess-dot')?.remove();
    updateInboxBadge(Math.max(0, inbox.unread - 1));
    inboxMark([item.id], { read: true }).catch(() => {});
  }
}

function closeInboxDetail() {
  $('inbox-reply-input').blur();
  $('inbox-detail').classList.add('hidden');
  inbox.detailId = null;
  inbox.detailItem = null;
  if (!$('inbox-sheet').classList.contains('hidden')) renderInbox();
}

function syncInboxDoneButton(item) {
  const b = $('btn-inbox-detail-done');
  b.textContent = item.done ? '↩ Move to inbox' : '✓ Done';
  b.classList.toggle('undo', !!item.done);
}

async function toggleInboxDetailDone() {
  const item = inbox.detailItem;
  if (!item) return;
  const b = $('btn-inbox-detail-done');
  const toDone = !item.done;
  b.disabled = true;
  try {
    await inboxMark([item.id], { done: toDone, read: true });
    item.done = toDone;
    item.read = true;
    if (navigator.vibrate) navigator.vibrate(8);
    // It now belongs to the other tab: drop it from this list and return to it.
    inbox.items = inbox.items.filter((x) => x.id !== item.id);
    showToast(toDone ? 'Done' : 'Moved to inbox', 1200);
    if (inbox.detailId === item.id) closeInboxDetail();
  } catch (e) {
    showToast('Couldn’t update: ' + e.message, 2500);
  } finally {
    b.disabled = false;
  }
}

function autoResizeInboxReply() {
  const ta = $('inbox-reply-input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  $('btn-inbox-reply-send').disabled = !ta.value.trim();
}

// Reply = a new Hermes chat seeded with this message as context. The bubble shows just your reply;
// the agent gets the full message plus where it came from (cron job + saved run output).
// `override` = text from a reply-prompt button (sent as-is; the typed draft is left alone).
async function sendInboxReply(override) {
  const item = inbox.detailItem;
  const ta = $('inbox-reply-input');
  const fromButton = typeof override === 'string';
  const reply = (fromButton ? override : ta.value).trim();
  if (!item || !reply || inbox.sending) return;
  inbox.sending = true;
  $('btn-inbox-reply-send').disabled = true;
  const when = new Date(item.ts).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const [jobId, stamp] = item.id.split('/');
  const prompt = [
    `I'm replying to a message you sent me from the "${item.job_name}" cron job (${when}).`,
    `Source: cron job ${jobId}, saved run output ~/.hermes/cron/output/${jobId}/${stamp}.md (it includes that run's full prompt and any data it used).`,
    '',
    '--- message ---',
    item.body.trim(),
    '--- end message ---',
    '',
    reply,
  ].join('\n');
  const draft = ta.value;
  ta.value = '';
  autoResizeInboxReply();
  closeOverlays();
  startNewChat();
  let ok = false;
  try {
    ok = await sendPrompt(prompt, [], null, { display: `↩ ${item.job_name} · ${when}\n${reply}` });
  } finally {
    inbox.sending = false;
  }
  if (!ok) {
    showToast(fromButton ? 'Couldn’t send — try again' : 'Couldn’t send — your reply is back in the box', 3000);
    // closeOverlays() above cleared the detail page; reopen it with the draft restored,
    // unless the user has already moved on to another message.
    if (inbox.detailId == null) {
      openInbox();
      openInboxDetail(item);
      ta.value = fromButton ? draft : reply;
      autoResizeInboxReply();
    }
  }
}

function setInboxView(view) {
  if (inbox.view === view) return;
  inbox.view = view;
  inbox.items = [];
  $('inbox-list').innerHTML = '';
  $('inbox-status').textContent = 'Loading…';
  renderInbox();
  loadInbox(view);
}

// ── Shake to Give Feedback (iOS DeviceMotion) ─────────────────────────
let lastShakeAt = 0;
function onDeviceMotion(ev) {
  const acc = ev.accelerationIncludingGravity || ev.acceleration;
  if (!acc) return;
  const mag = Math.hypot(acc.x || 0, acc.y || 0, acc.z || 0);
  // Gravity is ~9.8; a deliberate shake spikes past ~23 m/s^2
  if (mag > 23) {
    const now = Date.now();
    if (now - lastShakeAt > 1800) {
      lastShakeAt = now;
      openFeedbackSheet();
    }
  }
}

async function enableShakeDetection(fromUserTap = false) {
  if (typeof window.DeviceMotionEvent === 'undefined') {
    if (fromUserTap) showToast('Shake not supported on this browser');
    return false;
  }
  try {
    if (typeof DeviceMotionEvent.requestPermission === 'function') {
      if (!fromUserTap) return false; // iOS requires a user gesture
      const perm = await DeviceMotionEvent.requestPermission();
      if (perm !== 'granted') {
        showToast('Motion permission denied');
        return false;
      }
    }
    if (!state.shakeEnabled) {
      window.addEventListener('devicemotion', onDeviceMotion);
      state.shakeEnabled = true;
      localStorage.setItem('hm_shake_enabled', '1');
    }
    const detail = $('shake-status-detail');
    if (detail) detail.textContent = 'Active — shake your iPhone anytime to send feedback';
    const btn = $('btn-enable-shake');
    if (btn) btn.textContent = 'Enabled';
    if (fromUserTap) showToast('Shake to feedback enabled!');
    return true;
  } catch (e) {
    if (fromUserTap) showToast('Could not enable shake: ' + e.message);
    return false;
  }
}

function openFeedbackSheet() {
  closeOverlays();
  $('feedback-input').value = '';
  openSheet('feedback-sheet');
  setTimeout(() => $('feedback-input').focus(), 120);
}

async function submitFeedback() {
  const text = ($('feedback-input').value || '').trim();
  if (!text) return;
  const btn = $('btn-feedback-send');
  btn.disabled = true;
  try {
    const r = await fetch('/api/mobile/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        project: state.activeProject?.name || null,
        model: state.currentModel,
        provider: state.currentProvider,
        session_id: state.activeStoredId || state.activeSessionId || null,
      }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    closeOverlays();
    showToast('Feedback saved on your host!', 3000);
  } catch (e) {
    showToast('Feedback failed: ' + e.message, 3500);
  } finally {
    btn.disabled = false;
  }
}

function autoResizeInput() {
  const el = $('prompt-input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 140) + 'px';
}

function updateSendButtons() {
  const hasText = $('prompt-input').value.trim().length > 0;
  const hasAttach = state.pendingAttachments.length > 0;
  // Send stays put while a turn runs — a mid-turn send queues (and can be steered).
  $('btn-send').disabled = !hasText && !hasAttach;
  $('btn-send').classList.toggle('queueing', state.streaming);
  $('btn-send').setAttribute('aria-label', state.streaming ? 'Queue message' : 'Send');
  $('run-strip').classList.toggle('hidden', !state.streaming);
  const input = $('prompt-input');
  if (state.streaming) {
    if (!input.dataset.idlePlaceholder) input.dataset.idlePlaceholder = input.placeholder;
    input.placeholder = 'Queue a follow-up…';
  } else if (input.dataset.idlePlaceholder) {
    input.placeholder = input.dataset.idlePlaceholder;
    delete input.dataset.idlePlaceholder;
  }
  renderQueue();
}

function initUI() {
  $('btn-drawer').onclick = openDrawer;
  $('btn-project-pill').onclick = openDrawer;
  $('btn-drawer-close').onclick = closeOverlays;
  $('drawer-backdrop').onclick = closeOverlays;
  $('sheet-backdrop').onclick = closeOverlays;
  document.querySelectorAll('.sheet-close').forEach((b) => (b.onclick = closeOverlays));

  $('btn-model-pill').onclick = () => {
    renderModelSheet();
    openSheet('model-sheet');
  };
  $('btn-refresh-models').onclick = async () => {
    showToast('Refreshing models…');
    await loadModelOptions(true);
    showToast('Models refreshed');
  };
  $('model-search').addEventListener('input', renderModelSheet);

  $('btn-mcp').onclick = () => {
    openSheet('mcp-sheet');
    loadMcpServers();
  };
  $('btn-refresh-mcp').onclick = loadMcpServers;
  $('btn-test-tts').onclick = () => speakText('Hermes Voice is connected and ready.');
  $('btn-enable-shake').onclick = () => enableShakeDetection(true);
  $('btn-open-feedback').onclick = openFeedbackSheet;
  $('btn-feedback-cancel').onclick = closeOverlays;
  $('btn-feedback-send').onclick = submitFeedback;

  // Non-iOS browsers can attach devicemotion without permission prompt
  if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission !== 'function') {
    enableShakeDetection(false);
  }

  $('btn-voice-mode').classList.toggle('active', state.voiceReadAloud);
  $('btn-voice-mode').onclick = () => {
    state.voiceReadAloud = !state.voiceReadAloud;
    localStorage.setItem('hm_voice_read_aloud', state.voiceReadAloud ? '1' : '0');
    $('btn-voice-mode').classList.toggle('active', state.voiceReadAloud);
    if (state.voiceReadAloud) unlockAudioPlayer();
    showToast(state.voiceReadAloud ? 'Hermes Voice ON (replies read aloud)' : 'Hermes Voice OFF');
  };

  $('btn-new-chat').onclick = startNewChat;

  $('btn-status').onclick = () => openChatStatus();
  $('btn-status-close').onclick = closeOverlays;
  $('btn-status-refresh').onclick = () => refreshChatStatus();
  $('status-search').addEventListener('input', (e) => {
    chatStatus.query = e.target.value || '';
    renderChatStatus();
  });
  document.querySelectorAll('#status-tabs .status-chip').forEach((btn) => {
    btn.onclick = () => {
      chatStatus.filter = btn.dataset.filter || 'all';
      renderChatStatus();
    };
  });

  $('btn-inbox').onclick = openInbox;
  fetch('/api/mobile/vault').then((r) => (r.ok ? r.json() : null)).then((d) => setObsidianVault(d?.name)).catch(() => {});
  $('inbox-tab-inbox').onclick = () => setInboxView('inbox');
  $('inbox-tab-done').onclick = () => setInboxView('done');
  $('btn-inbox-close').onclick = closeOverlays;
  $('btn-inbox-detail-back').onclick = closeInboxDetail;
  $('btn-inbox-detail-out').onclick = closeInboxDetail;
  $('btn-inbox-detail-done').onclick = toggleInboxDetailDone;
  $('btn-inbox-reply-send').onclick = sendInboxReply;
  const inboxReply = $('inbox-reply-input');
  inboxReply.addEventListener('input', autoResizeInboxReply);
  inboxReply.addEventListener('keydown', (e) => {
    // Desktop keyboards: Enter sends, Shift+Enter = newline. Touch keyboards keep Return as newline.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !window.matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      sendInboxReply();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('inbox-detail').classList.contains('hidden')) closeInboxDetail();
    else if (!$('inbox-sheet').classList.contains('hidden')) closeOverlays();
    else if (!$('status-sheet').classList.contains('hidden')) closeOverlays();
  });
  loadInbox('inbox');
  // Keep the badge fresh: poll every 2 min while visible, and on return to the app.
  inbox.pollTimer = setInterval(() => { if (document.visibilityState === 'visible') loadInbox(inbox.view, { fromPoll: true }); }, 120000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadInbox(inbox.view, { fromPoll: true }); });

  // Native shell (ios-app): hands-free voice mode runs natively so it survives screen lock.
  if (window.HERMES_NATIVE?.voice && window.ReactNativeWebView) {
    const vb = $('btn-native-voice');
    vb.classList.remove('hidden');
    vb.onclick = () => {
      if (state.activeStoredId) markSeen(state.activeStoredId, hostNowSeconds(state.activeStoredId));
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'voice.start',
        storedSessionId: state.activeStoredId || null,
        cwd: state.activeProject?.primary_path || null,
        model: state.currentModel || undefined,
        provider: state.currentProvider || undefined,
      }));
    };
    // Called by the shell when voice mode ends: show the spoken turns as normal chat history.
    window.hermesNativeVoiceEnded = (storedId) => {
      scheduleSessionsReload();
      if (storedId) resumeSession(storedId);
    };
  }

  const searchInput = $('session-search');
  searchInput.addEventListener('input', () => runSessionSearch(searchInput.value));
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchInput.blur(); if (e.key === 'Escape') clearSessionSearch(); });

  const input = $('prompt-input');
  input.addEventListener('input', () => { autoResizeInput(); updateSendButtons(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.innerWidth > 700) {
      e.preventDefault();
      sendPrompt();
    }
  });

  // Reconnect immediately when returning to the PWA on iOS or regaining network.
  // Leaving the app: flush pending seen watermarks & hand queued follow-ups to the host (without popping before ack).
  const handOffQueue = () => {
    flushSeenNow();
    if (state.streaming && state.queue.length && state.activeSessionId) flushQueueToServer(state.activeSessionId, false);
  };
  window.addEventListener('pagehide', handOffQueue);
  // Keep unread dots / menu badge fresh while the app is open.
  setInterval(() => {
    if (document.visibilityState === 'visible' && state.connected) scheduleSessionsReload();
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      handOffQueue();
      return;
    }
    if (document.visibilityState === 'visible' && state.connected) scheduleSessionsReload();
    if (document.visibilityState === 'visible' && (!state.ws || state.ws.readyState !== WebSocket.OPEN)) {
      state.reconnectAttempts = 0;
      connectWS();
    }
  });
  window.addEventListener('online', () => {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      state.reconnectAttempts = 0;
      connectWS();
    }
  });

  // Keep layout height synced to iOS Safari / WKWebView visualViewport when keyboard opens/closes
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const rootStyle = document.documentElement.style;
    let vvRaf = 0;
    let wasKbOpen = false;
    // Track baseline full height so WKWebView (where innerHeight shrinks along with vv.height) still detects keyboard open.
    let baseHeight = Math.max(window.innerHeight, vv.height);
    const isTextInputFocused = () => {
      const a = document.activeElement;
      return Boolean(a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'file'].includes(a.type))));
    };
    const syncViewport = () => {
      vvRaf = 0;
      if (!isTextInputFocused()) {
        baseHeight = Math.max(baseHeight, window.innerHeight, vv.height);
      }
      rootStyle.setProperty('--app-h', `${Math.round(vv.height)}px`);
      rootStyle.setProperty('--vv-top', `${Math.max(0, Math.round(vv.offsetTop))}px`);
      const shrunkVsInner = window.innerHeight - vv.height > 120;
      const shrunkVsBase = baseHeight - vv.height > 120;
      const kbOpen = shrunkVsInner || (shrunkVsBase && isTextInputFocused());
      $('app').classList.toggle('kb-open', kbOpen);
      $('inbox-detail')?.classList.toggle('kb-open', kbOpen);
      if (kbOpen && !wasKbOpen && $('inbox-detail')?.classList.contains('hidden')) {
        // Keep latest messages visible above the composer when the keyboard slides up.
        requestAnimationFrame(() => scrollChatToBottom(true));
      }
      wasKbOpen = kbOpen;
      // Undo any layout-viewport scroll iOS leaves behind (both on open and close)
      if (window.scrollY || document.documentElement.scrollTop) window.scrollTo(0, 0);
    };
    const queueSync = () => { if (!vvRaf) vvRaf = requestAnimationFrame(syncViewport); };
    syncViewport();
    vv.addEventListener('resize', queueSync);
    vv.addEventListener('scroll', queueSync);
    window.addEventListener('scroll', queueSync, { passive: true });
    window.addEventListener('orientationchange', () => {
      setTimeout(() => {
        baseHeight = Math.max(window.innerHeight, vv.height);
        syncViewport();
      }, 300);
    });
    // iOS animates the keyboard in; re-sync after it settles
    document.addEventListener('focusin', () => { queueSync(); setTimeout(syncViewport, 350); });
    document.addEventListener('focusout', () => setTimeout(syncViewport, 350));
  }

  $('btn-send').onclick = () => sendPrompt();
  $('btn-stop').onclick = interruptTurn;

  $('btn-attach').onclick = () => $('file-input').click();
  $('file-input').addEventListener('change', (e) => {
    addPendingFiles(e.target.files);
    e.target.value = '';
  });

  $('btn-mic').onclick = () => {
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      stopRecording(false);
    } else {
      startRecording();
    }
  };
  $('btn-rec-cancel').onclick = () => stopRecording(true);
  $('btn-rec-stop').onclick = () => stopRecording(false);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

initUI();
if (location.pathname === '/status') openChatStatus({ pushUrl: false });
connectWS();
