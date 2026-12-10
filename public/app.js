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
  serverRequests: [],

  // Desktop-parity busy handling: sends during a live turn queue here; each can be steered in.
  queue: [],                 // [{ id, text, attachments }]
  stopRequested: false,      // Stop pauses auto-drain of the queue
  steeredThisTurn: false,
  bgSessions: new Map(),     // runtime sid -> { storedId, closeTimer } — turns left running on the host
  seen: {},                  // storedId -> last_active (s) when this phone last looked at it
  favExtra: new Map(),       // favorited sessions that fell outside the recent listing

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

function renderMarkdown(raw) {
  const src = String(raw || '');
  // Extract fenced code blocks first so inline rules don't touch them
  const blocks = [];
  let text = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000BLOCK${idx}\u0000`;
  });

  text = escapeHtml(text);

  // Extract markdown links before inline emphasis so URLs containing * or _ aren't mangled
  const links = [];
  const stashLink = (href, label) => {
    const idx = links.length;
    links.push(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return `\u0000LINK${idx}\u0000`;
  };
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
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, href) => stashLink(href, label));
  // <https://…> autolinks (already HTML-escaped)
  text = text.replace(/&lt;(https?:\/\/[^\s]+?)&gt;/g, (_, href) => stashLink(href, href));
  // `https://…` — a URL alone in inline code is still something you want to tap
  text = text.replace(/`(https?:\/\/[^\s`]+)`/g, (_, href) => stashLink(href, `<code>${href}</code>`));
  // Bare URLs and www. hosts
  text = text.replace(/(^|[\s(\[*_~|>]|&quot;)((?:https?:\/\/|www\.)[^\s<\u0000]+)/g, (_, pre, url) => {
    const [u, trail] = splitTrail(url);
    if (!u || /^(https?:\/\/|www\.)$/.test(u)) return pre + url;
    const href = u.startsWith('www.') ? `https://${u}` : u;
    return pre + stashLink(href, u) + trail;
  });

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // Bold & italic
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // Restore links
  text = text.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => links[Number(idx)] || '');

  // Line-by-line block formatting
  const lines = text.split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;
  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes('-');
  const splitCells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // GFM tables (header + separator), or a bare run of ≥2 pipe rows the model emitted without one.
    if (isTableRow(line) && i + 1 < lines.length && (isTableSep(lines[i + 1]) || isTableRow(lines[i + 1]))) {
      closeLists();
      const hasHeader = isTableSep(lines[i + 1]);
      const rows = [];
      let j = i;
      if (hasHeader) { rows.push(splitCells(lines[i])); j = i + 2; }
      while (j < lines.length && (isTableRow(lines[j]) || (isTableSep(lines[j]) && !hasHeader))) {
        if (!isTableSep(lines[j])) rows.push(splitCells(lines[j]));
        j++;
      }
      const cols = Math.max(...rows.map((r) => r.length));
      const cellRow = (r, tag) => `<tr>${Array.from({ length: cols }, (_, k) => `<${tag}>${r[k] ?? ''}</${tag}>`).join('')}</tr>`;
      const head = hasHeader ? `<thead>${cellRow(rows[0], 'th')}</thead>` : '';
      const body = (hasHeader ? rows.slice(1) : rows).map((r) => cellRow(r, 'td')).join('');
      out.push(`<div class="md-table-wrap"><table>${head}<tbody>${body}</tbody></table></div>`);
      i = j - 1;
      continue;
    }
    if (/^\u0000BLOCK\d+\u0000$/.test(line.trim())) {
      closeLists();
      out.push(line.trim());
    } else if (/^###\s+(.+)/.test(line)) {
      closeLists();
      out.push(`<h3>${line.replace(/^###\s+/, '')}</h3>`);
    } else if (/^##\s+(.+)/.test(line)) {
      closeLists();
      out.push(`<h2>${line.replace(/^##\s+/, '')}</h2>`);
    } else if (/^#\s+(.+)/.test(line)) {
      closeLists();
      out.push(`<h1>${line.replace(/^#\s+/, '')}</h1>`);
    } else if (/^&gt;\s?(.+)/.test(line)) {
      closeLists();
      out.push(`<blockquote>${line.replace(/^&gt;\s?/, '')}</blockquote>`);
    } else if (/^[-*]\s+(.+)/.test(line)) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${line.replace(/^[-*]\s+/, '')}</li>`);
    } else if (/^\d+\.\s+(.+)/.test(line)) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push(`<li>${line.replace(/^\d+\.\s+/, '')}</li>`);
    } else if (line.trim() === '') {
      closeLists();
    } else {
      closeLists();
      out.push(`<p>${line}</p>`);
    }
  }
  closeLists();

  return out.join('\n').replace(/\u0000BLOCK(\d+)\u0000/g, (_, idx) => blocks[Number(idx)] || '');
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

function clearServerRequests(sendDeny = false) {
  const items = state.serverRequests.splice(0);
  if (sendDeny) {
    for (const item of items) {
      try {
        if (item.ws && item.ws.readyState === WebSocket.OPEN) {
          item.ws.send(JSON.stringify({ jsonrpc: '2.0', id: item.msg.id, result: { choice: 'deny' } }));
        }
      } catch {}
    }
  }
  $('action-banner')?.classList.add('hidden');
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
    // Background runtimes were bound to this socket; the host parks them and keeps them running.
    for (const bg of state.bgSessions.values()) clearTimeout(bg.closeTimer);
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
  if (closeDrawer) setTimeout(() => $('prompt-input').focus(), 50);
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
      <button class="star-btn${starred ? ' starred' : ''}" aria-label="${starred ? 'Unstar' : 'Star'}" title="${starred ? 'Unstar' : 'Star'}">${starred ? '★' : '☆'}</button>
    `;
    card.querySelector('.nav-item-col').addEventListener('click', () => {
      if (card.dataset.longPressed) { delete card.dataset.longPressed; return; }
      resumeSession(s.id);
    });
    attachLongPress(card.querySelector('.nav-item-col'), () => { card.dataset.longPressed = '1'; promptRename(s); });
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
  // REST listing carries cwd + last_active (needed for folders and unread dots); RPC is the fallback.
  try {
    const r = await fetch('/api/sessions?limit=150');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    // Cron + one-shot runs are machine traffic, not chats (RPC session.list hid them too).
    const HIDDEN_SOURCES = new Set(['cron', 'oneshot']);
    state.sessions = (d.sessions || [])
      .filter((s) => !s.hidden && !s.archived && (!HIDDEN_SOURCES.has(s.source) || isStarred(s.id)))
      .slice(0, 60);
  } catch {
    const res = await rpc('session.list', { limit: 35 });
    state.sessions = res.sessions || [];
  }
  await loadMissingFavorites();
  // Looking at it right now counts as seen.
  if (state.activeStoredId && document.visibilityState === 'visible') {
    const cur = state.sessions.find((s) => s.id === state.activeStoredId);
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
function markSeen(storedId, ts) {
  if (!storedId) return;
  const v = Number(ts) || Date.now() / 1000;
  if ((state.seen[storedId] || 0) >= v) return;
  state.seen[storedId] = v;
  seenPending[storedId] = v;
  clearTimeout(seenFlushTimer);
  seenFlushTimer = setTimeout(() => {
    const body = { seen: { ...seenPending } };
    for (const k of Object.keys(seenPending)) delete seenPending[k];
    fetch('/api/mobile/seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {});
  }, 400);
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
  const missing = Object.keys(state.starred || {}).filter((id) => !state.sessions.some((s) => s.id === id) && !state.favExtra.has(id));
  await Promise.all(missing.slice(0, 20).map(async (id) => {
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
  attachLongPress(col, () => { row.dataset.longPressed = '1'; promptRename(s); });
  row.querySelector('.rename-btn').addEventListener('click', (e) => { e.stopPropagation(); promptRename(s); });
  row.querySelector('.star-btn').addEventListener('click', (e) => toggleStar(s.id, e));
  return row;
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
  let temporary = false;
  if (storedId === state.activeStoredId && state.activeSessionId) runtimeSid = state.activeSessionId;
  for (const [sid, bg] of state.bgSessions) if (!runtimeSid && bg.storedId === storedId) runtimeSid = sid;
  try {
    if (!runtimeSid) {
      const res = await rpc('session.resume', { session_id: storedId, lazy: true, omit_messages: true });
      runtimeSid = res.session_id;
      temporary = !res.running;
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
    showToast(r?.pending ? 'Renamed (saves after first message)' : 'Renamed');
    scheduleSessionsReload();
  } catch (e) {
    showToast('Rename failed: ' + e.message, 3500);
  } finally {
    if (temporary && runtimeSid && runtimeSid !== state.activeSessionId && !state.bgSessions.has(runtimeSid)) {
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
  const html = escapeHtml(clean).replace(/&gt;&gt;&gt;/g, '<mark>').replace(/&lt;&lt;&lt;/g, '</mark>');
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
  $('search-results').classList.toggle('hidden', !searching);
  $('drawer-sections').classList.toggle('hidden', searching);
  clearTimeout(searchTimer);
  if (!searching) return;
  const seq = ++searchSeq;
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
    markSeen(storedId, Date.now() / 1000);
    if (state.activeStoredId !== storedId) markSeen(state.activeStoredId, Date.now() / 1000);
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

function renderHistory(messages) {
  revokeAllBlobUrls();
  const box = $('messages');
  box.innerHTML = '';
  const visible = (messages || []).filter((m) => (m.role === 'user' || m.role === 'assistant') && extractMessageText(m).trim());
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
    try {
      const res = await rpc('config.set', {
        session_id: state.activeSessionId,
        key: 'model',
        value: `${modelName} --provider ${providerSlug} --session`,
      });
      if (res?.confirm_required) {
        const msg = res.warning || res.message || `Switch to ${modelName}? This model may have higher cost.`;
        if (!window.confirm(msg)) {
          showToast('Model switch cancelled');
          return;
        }
        await rpc('config.set', {
          session_id: state.activeSessionId,
          key: 'model',
          value: `${modelName} --provider ${providerSlug} --session`,
          confirm_expensive_model: true,
        });
      }
      applyModel();
      showToast(`Switched to ${modelName} (${providerDisplayName(providerSlug)})`);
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
async function ensureSession() {
  if (state.activeSessionId) return state.activeSessionId;
  const cwd = state.activeProject?.primary_path || '';
  const params = {
    source: 'gui',
    model: state.currentModel,
    provider: state.currentProvider,
  };
  if (cwd) params.cwd = cwd;
  const res = await rpc('session.create', params);
  state.activeSessionId = res.session_id;
  state.activeStoredId = res.stored_session_id;
  markSeen(state.activeStoredId, Date.now() / 1000); // start tracking unread for chats begun here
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
      bubble.textContent = text;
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
    // Long-press your own message to copy it.
    const bubble = wrap.querySelector('.msg-bubble');
    if (bubble) attachLongPress(bubble, () => copyMessageText(wrap.dataset.rawText || text));
  }

  $('messages').appendChild(wrap);
  scrollChatToBottom();
  return wrap;
}

async function sendPrompt(rawText, presetAttachments, submitExtra = null) {
  const fromComposer = rawText == null;
  const text = (rawText ?? $('prompt-input').value).trim();
  const attachments = presetAttachments ? [...presetAttachments] : [...state.pendingAttachments];
  if (!text && attachments.length === 0) return;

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
    return;
  }
  state.stopRequested = false;
  state.steeredThisTurn = false;
  updateSendButtons();

  const userMsgEl = appendMessage('user', text, { attachments });
  state.streaming = true;
  state.streamBuffer = '';
  state.streamTools.clear();
  state.streamMsgEl = appendMessage('assistant', '', { model: `${providerDisplayName(state.currentProvider)} · ${state.currentModel}` });
  const thinkEl = state.streamMsgEl.querySelector('.thinking-line');
  thinkEl.textContent = attachments.length > 0 ? 'Uploading attachments…' : 'Thinking…';
  thinkEl.classList.remove('hidden');
  scrollChatToBottom(true);
  updateSendButtons();

  try {
    const sid = await ensureSession();
    state.streamSessionId = sid;
    let finalPrompt = text;
    if (attachments.length > 0) {
      const refs = await uploadAndAttachAll(sid, attachments);
      if (refs.length > 0) {
        finalPrompt = [refs.join(' '), text].filter(Boolean).join('\n');
      }
      if (!finalPrompt) {
        finalPrompt = 'Please inspect the attached image(s)/file(s).';
      }
      thinkEl.textContent = 'Thinking…';
    }
    state.sessionHasTurns = true;
    const submitRes = await rpc('prompt.submit', { session_id: sid, text: finalPrompt, ...(submitExtra || {}) });
    if (submitRes?.user_row_id != null && userMsgEl) userMsgEl.dataset.rowId = String(submitRes.user_row_id);
    return true;
  } catch (e) {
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
    finishStreamError(e.message);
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
    // Fallback for contexts where the async clipboard API is blocked.
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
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
// (truncate_before_row_id + confirm_truncate) and resubmit the same text.
async function regenerateFrom(assistantEl) {
  if (state.streaming) { showToast('Wait for the current turn or tap Stop first'); return; }
  let userEl = assistantEl.previousElementSibling;
  while (userEl && !userEl.classList.contains('user')) userEl = userEl.previousElementSibling;
  if (!userEl) { showToast('Nothing to regenerate'); return; }
  const text = userEl.dataset.rawText || userEl.querySelector('.msg-bubble')?.textContent || '';
  const rowId = Number(userEl.dataset.rowId);
  if (!text.trim() || !Number.isInteger(rowId)) {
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
  const ok = await sendPrompt(text, [], {
    truncate_before_row_id: rowId,
    confirm_truncate: true,
    ...(isFirstTurn ? { confirm_empty_truncate: true } : {}),
  });
  if (!ok) {
    // Host refused the rewind (history unchanged) — put the old turn back above the error note.
    const box = $('messages');
    const errEl = box.lastElementChild;
    for (const el of removed) box.insertBefore(el, errEl);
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
    const canSteer = state.streaming && item.text && item.attachments.length === 0;
    row.innerHTML = `
      <span class="queue-text">${escapeHtml(preview)}${attachNote}</span>
      ${state.streaming
        ? (canSteer ? '<button class="queue-btn steer" title="Correct the current turn now">Steer</button>' : '')
        : '<button class="queue-btn steer">Send</button>'}
      <button class="queue-btn remove" aria-label="Remove from queue">✕</button>`;
    row.querySelector('.steer')?.addEventListener('click', () => steerQueued(item.id));
    row.querySelector('.remove').addEventListener('click', () => {
      state.queue = state.queue.filter((q) => q.id !== item.id);
      renderQueue();
    });
    box.appendChild(row);
  }
}

function takeQueued(id) {
  const item = state.queue.find((q) => q.id === id);
  if (item) state.queue = state.queue.filter((q) => q.id !== id);
  return item;
}

async function steerQueued(id) {
  const item = state.queue.find((q) => q.id === id);
  if (!item) return;
  if (!state.streaming) {
    takeQueued(id);
    renderQueue();
    sendPrompt(item.text, item.attachments);
    return;
  }
  const sid = state.streamSessionId || state.activeSessionId;
  if (!sid) return;
  try {
    const res = await rpc('session.redirect', { session_id: sid, text: item.text });
    if (res?.status !== 'redirected' && res?.status !== 'queued') throw new Error(res?.status || 'rejected');
    takeQueued(id);
    // Seal the partial reply, show the correction, and stream the redirected turn into a fresh bubble.
    if (state.streamMsgEl) {
      if (state.streamRenderRaf) { cancelAnimationFrame(state.streamRenderRaf); state.streamRenderRaf = null; }
      const bubble = state.streamMsgEl.querySelector('.msg-bubble');
      if (bubble) bubble.innerHTML = renderMarkdown(state.streamBuffer);
      state.streamMsgEl.querySelector('.thinking-line')?.classList.add('hidden');
      if (!state.streamBuffer.trim() && !state.streamMsgEl.querySelector('.tool-pill')) state.streamMsgEl.remove();
    }
    appendMessage('user', item.text);
    state.steeredThisTurn = true;
    beginStreamBubble(sid, 'Steering…');
    showToast(res.status === 'queued' ? 'Steer queued for next step' : 'Steered');
  } catch (e) {
    // Turn ended or agent can't redirect right now — leave it queued so it still runs next.
    showToast('Couldn’t steer — it’ll run after this turn');
  }
  renderQueue();
}

function drainQueue() {
  if (state.streaming || state.stopRequested || state.queue.length === 0) {
    renderQueue();
    return;
  }
  const next = state.queue.shift();
  renderQueue();
  sendPrompt(next.text, next.attachments);
}

// Hand any client-side queue to the host so it keeps running without this tab.
async function flushQueueToServer(sid) {
  if (!sid || !state.connected || state.queue.length === 0) return;
  const items = state.queue.splice(0);
  renderQueue();
  for (const item of items) {
    try {
      let finalPrompt = item.text;
      if (item.attachments.length) {
        const refs = await uploadAndAttachAll(sid, item.attachments);
        finalPrompt = [refs.join(' '), item.text].filter(Boolean).join('\n') || 'Please inspect the attached image(s)/file(s).';
      }
      await rpc('prompt.submit', { session_id: sid, text: finalPrompt, queued: true });
    } catch (e) {
      console.warn('queue flush failed', e);
    }
  }
}

// Leave the current session without stopping it: running turns keep going on the host.
function parkActiveSession() {
  const sid = state.activeSessionId;
  const running = state.streaming && sid;
  // Leaving = "last looked at now"; anything the turn writes after this shows as unread.
  if (state.activeStoredId) markSeen(state.activeStoredId, Date.now() / 1000);
  if (sid && state.queue.length) flushQueueToServer(sid);
  state.queue = [];
  state.stopRequested = false;
  resetStream();
  if (!sid || !state.connected) return;
  if (running) {
    state.bgSessions.set(sid, { storedId: state.activeStoredId, closeTimer: null });
  } else {
    clearServerRequests(true);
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

  if (type === 'error') {
    finishStreamError(payload?.message || payload?.error || 'Agent error');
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

function renderNextServerRequest() {
  const banner = $('action-banner');
  const next = state.serverRequests[0];
  if (!next) {
    banner.classList.add('hidden');
    return;
  }
  const { msg, ws } = next;
  const p = msg.params || {};
  const queueNote = state.serverRequests.length > 1 ? ` (${state.serverRequests.length} pending)` : '';
  banner.innerHTML = `
    <div class="action-title">Approval Needed${queueNote}</div>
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
    state.serverRequests.push({ msg, ws });
    if (state.serverRequests.length === 1) {
      renderNextServerRequest();
    } else {
      renderNextServerRequest();
    }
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

async function interruptTurn() {
  const sid = state.streamSessionId || state.activeSessionId;
  if (!sid) return;
  state.stopRequested = true; // keep queued items, but don't auto-run them after a Stop
  renderQueue();
  try {
    await rpc('session.interrupt', { session_id: sid });
    showToast('Interrupted');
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
      $('recording-bar').classList.add('hidden');
      $('btn-mic').classList.remove('recording');
      if (state.recordingCancelled || state.mediaChunks.length === 0) return;

      const blob = new Blob(state.mediaChunks, { type: recorder.mimeType || 'audio/mp4' });
      await transcribeBlob(blob);
    };

    recorder.start();
    $('rec-label').textContent = 'Listening…';
    $('recording-bar').classList.remove('hidden');
    $('btn-mic').classList.add('recording');
  } catch (e) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    const reason = e?.name === 'NotAllowedError' ? 'Mic permission denied' : (e?.message || e?.name || 'Mic unavailable');
    showToast(reason, 3200);
  } finally {
    state.mediaStarting = false;
  }
}

function stopRecording(cancel = false) {
  state.recordingCancelled = cancel;
  if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
    state.mediaRecorder.stop();
  }
}

async function transcribeBlob(blob) {
  showToast('Transcribing with Hermes STT…', 4000);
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
    showToast('Transcribed');
    if (state.voiceReadAloud) {
      sendPrompt();
    }
  } catch (e) {
    showToast('Transcription failed: ' + e.message, 3500);
  }
}

async function speakText(rawText) {
  const clean = String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' code block omitted. ')
    .replace(/[`*_#>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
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
  $('inbox-sheet').classList.add('hidden');
}

// ── Inbox: Signal deliveries with live daily-note checkboxes ──────────
const inbox = { view: 'inbox', items: [], unread: 0, loading: false, pollTimer: null };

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

async function loadInbox(view = inbox.view) {
  inbox.loading = true;
  try {
    const r = await fetch(`/api/mobile/inbox?view=${view}`, { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.error || `HTTP ${r.status}`);
    inbox.items = d.items || [];
    updateInboxBadge(d.unread || 0);
    if (!$('inbox-sheet').classList.contains('hidden')) renderInbox();
  } catch (e) {
    if (!$('inbox-sheet').classList.contains('hidden')) $('inbox-status').textContent = 'Couldn’t load inbox: ' + e.message;
  } finally {
    inbox.loading = false;
  }
}

async function inboxMark(ids, flags) {
  const r = await fetch('/api/mobile/inbox/mark', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, ...flags }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}

// Render a message body: markdown for prose, real checkboxes for task lines.
function inboxBodyEl(item) {
  const wrap = document.createElement('div');
  wrap.className = 'inbox-body md';
  const taskByLine = new Map(item.tasks.map((t) => [t.line, t]));
  const lines = item.body.split('\n');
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
    if (!task) { buf.push(line); return; }
    flush();
    const text = line
      .replace(/^\s*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .trim();
    const row = document.createElement('label');
    row.className = 'inbox-task' + (task.checked ? ' checked' : '');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!task.checked;
    const span = document.createElement('span');
    span.className = 'inbox-task-text';
    span.innerHTML = renderMarkdown(text).replace(/^<p>|<\/p>$/g, '');
    const tag = document.createElement('span');
    tag.className = 'inbox-task-src';
    if (task.source === 'vault') {
      const ref = task.refs[task.refs.length - 1];
      tag.textContent = ref.date ? `note ${ref.date.slice(5)}` : 'daily note';
      tag.title = `Checks ${ref.file}`;
    } else {
      tag.textContent = 'here only';
      tag.title = 'Not found in a daily note — tracked in the app only';
    }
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
  const card = document.querySelector(`.inbox-card[data-id="${CSS.escape(item.id)}"]`);
  const el = card?.querySelector('.inbox-progress');
  if (!el) return;
  const total = item.tasks.length;
  const done = item.tasks.filter((t) => t.checked).length;
  el.textContent = total ? `${done}/${total}` : '';
  el.classList.toggle('complete', total > 0 && done === total);
}

function renderInbox() {
  const list = $('inbox-list');
  list.innerHTML = '';
  $('inbox-tab-inbox').classList.toggle('active', inbox.view === 'inbox');
  $('inbox-tab-done').classList.toggle('active', inbox.view === 'done');
  const items = inbox.items;
  $('inbox-status').textContent = inbox.view === 'inbox'
    ? (items.length ? `${inbox.unread} new · ${items.length} in inbox · tap a card to expand, swipe or ✓ to archive` : '')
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
    const preview = item.body.replace(/[#*_`>|\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
    card.innerHTML = `
      <div class="inbox-card-head">
        ${unread ? '<span class="sess-dot unread"></span>' : ''}
        <div class="inbox-card-title">${escapeHtml(item.job_name)}</div>
        <span class="inbox-progress${total && done === total ? ' complete' : ''}">${total ? `${done}/${total}` : ''}</span>
        <span class="inbox-time">${escapeHtml(inboxTimeLabel(item.ts))}</span>
        <button class="inbox-archive" aria-label="${item.done ? 'Move to inbox' : 'Mark done'}" title="${item.done ? 'Move to inbox' : 'Mark done'}">${item.done ? '↩' : '✓'}</button>
      </div>
      <div class="inbox-preview">${escapeHtml(preview)}</div>`;
    const expand = () => {
      if (card.classList.contains('open')) { card.classList.remove('open'); return; }
      card.classList.add('open');
      if (!card.querySelector('.inbox-body')) card.appendChild(inboxBodyEl(item));
      if (unread && !item.read) {
        item.read = true;
        card.classList.remove('unread');
        card.querySelector('.sess-dot')?.remove();
        updateInboxBadge(Math.max(0, inbox.unread - 1));
        inboxMark([item.id], { read: true }).catch(() => {});
      }
    };
    card.querySelector('.inbox-card-head').addEventListener('click', (e) => {
      if (e.target.closest('.inbox-archive')) return;
      expand();
    });
    card.querySelector('.inbox-preview').addEventListener('click', expand);
    card.querySelector('.inbox-archive').addEventListener('click', (e) => {
      e.stopPropagation();
      archiveInboxItem(item, card);
    });
    attachSwipeToArchive(card, () => archiveInboxItem(item, card));
    list.appendChild(card);
  }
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
    if (Math.abs(dx) > 90) onArchive();
  };
  card.addEventListener('touchend', end);
  card.addEventListener('touchcancel', end);
}

function openInbox() {
  closeOverlays();
  openSheet('inbox-sheet');
  $('inbox-status').textContent = 'Loading…';
  if (!inbox.items.length) $('inbox-list').innerHTML = '';
  else renderInbox();
  loadInbox();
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

  $('btn-inbox').onclick = openInbox;
  $('inbox-tab-inbox').onclick = () => setInboxView('inbox');
  $('inbox-tab-done').onclick = () => setInboxView('done');
  loadInbox('inbox');
  // Keep the badge fresh: poll every 2 min while visible, and on return to the app.
  inbox.pollTimer = setInterval(() => { if (document.visibilityState === 'visible') loadInbox(); }, 120000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadInbox(); });

  // Native shell (ios-app): hands-free voice mode runs natively so it survives screen lock.
  if (window.HERMES_NATIVE?.voice && window.ReactNativeWebView) {
    const vb = $('btn-native-voice');
    vb.classList.remove('hidden');
    vb.onclick = () => {
      if (state.activeStoredId) markSeen(state.activeStoredId, Date.now() / 1000);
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
  // Leaving the app: hand queued follow-ups to the host so they run even if iOS suspends us.
  const handOffQueue = () => {
    if (state.streaming && state.queue.length && state.activeSessionId) flushQueueToServer(state.activeSessionId);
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

  // Keep layout height synced to iOS Safari visualViewport when keyboard opens/closes
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const rootStyle = document.documentElement.style;
    let vvRaf = 0;
    const syncViewport = () => {
      vvRaf = 0;
      rootStyle.setProperty('--app-h', `${Math.round(vv.height)}px`);
      rootStyle.setProperty('--vv-top', `${Math.max(0, Math.round(vv.offsetTop))}px`);
      const kbOpen = window.innerHeight - vv.height > 120;
      $('app').classList.toggle('kb-open', kbOpen);
      // When the keyboard closes, undo any layout-viewport scroll iOS left behind
      if (!kbOpen && (window.scrollY || document.documentElement.scrollTop)) window.scrollTo(0, 0);
    };
    const queueSync = () => { if (!vvRaf) vvRaf = requestAnimationFrame(syncViewport); };
    syncViewport();
    vv.addEventListener('resize', queueSync);
    vv.addEventListener('scroll', queueSync);
    window.addEventListener('orientationchange', () => setTimeout(syncViewport, 300));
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
connectWS();
