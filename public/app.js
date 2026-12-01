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
  streamTurnId: null,
  streamMsgEl: null,
  streamBuffer: '',
  streamTools: new Map(),

  voiceReadAloud: localStorage.getItem('hm_voice_read_aloud') === '1',
  audioPlayer: null,
  mediaRecorder: null,
  mediaChunks: [],
  recordingCancelled: false,

  mcpServers: [],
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

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // Bold & italic
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // Links
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // Line-by-line block formatting
  const lines = text.split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;
  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  for (const line of lines) {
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

function scrollChatToBottom() {
  const sc = $('chat-scroll');
  sc.scrollTop = sc.scrollHeight;
}

// ── JSON-RPC over WebSocket ───────────────────────────────────────────
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/api/ws`;
  const ws = new WebSocket(url);
  state.ws = ws;

  setConnStatus('connecting');

  ws.addEventListener('open', async () => {
    state.connected = true;
    setConnStatus('connected');
    try {
      await Promise.all([loadStars(), loadProjects(), loadSessions(), loadModelOptions()]);
    } catch (e) {
      console.error('init error', e);
    }
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.id !== undefined && state.pendingRpc.has(msg.id)) {
      const { resolve, reject } = state.pendingRpc.get(msg.id);
      state.pendingRpc.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }

    if (msg.method === 'event' && msg.params) {
      handleGatewayEvent(msg.params);
    } else if (msg.id !== undefined && msg.method) {
      // Server->client request (e.g. approval / clarify)
      handleServerRequest(msg);
    } else if (msg.method === 'proxy.error') {
      showToast('Hermes backend error: ' + (msg.params?.message || 'disconnected'), 4000);
    }
  });

  ws.addEventListener('close', () => {
    state.connected = false;
    setConnStatus('error');
    for (const { reject } of state.pendingRpc.values()) {
      reject(new Error('WebSocket closed'));
    }
    state.pendingRpc.clear();
    setTimeout(connectWS, 2500);
  });

  ws.addEventListener('error', () => {
    setConnStatus('error');
  });
}

function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to Hermes'));
      return;
    }
    const id = state.rpcId++;
    state.pendingRpc.set(id, { resolve, reject });
    state.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    setTimeout(() => {
      if (state.pendingRpc.has(id)) {
        state.pendingRpc.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }
    }, 30000);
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
async function loadProjects() {
  const res = await rpc('projects.list', {});
  const all = (res.projects || []).filter((p) => !p.archived);
  // Put /20-areas/ projects first, sorted alphabetically
  const areas = all.filter((p) => (p.primary_path || '').includes('/20-areas/'));
  const others = all.filter((p) => !(p.primary_path || '').includes('/20-areas/'));
  state.projects = [...areas.sort((a, b) => a.name.localeCompare(b.name)), ...others];

  const savedId = localStorage.getItem('hm_project_id');
  const picked =
    state.projects.find((p) => p.id === savedId) ||
    state.projects.find((p) => p.id === res.active_id) ||
    areas[0] ||
    state.projects[0] ||
    null;

  if (!state.activeProject && picked) {
    state.activeProject = picked;
    state.expandedProjectId = picked.id;
    updateProjectUI();
  }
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
  const name = state.activeProject ? state.activeProject.name : 'Hermes';
  $('active-project-name').textContent = name;
  $('empty-title').textContent = name;
  $('empty-subtitle').textContent = state.activeProject?.primary_path
    ? shortPath(state.activeProject.primary_path)
    : 'Connected to your Hermes host';
  $('home-sessions-label').textContent = `Recent in ${name}`;
  $('prompt-input').placeholder = `Start a session in ${name}…`;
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
  if (!proj) return;
  if (!state.projectSessions.has(proj.id)) {
    box.innerHTML = '<div class="home-session-empty">Loading sessions…</div>';
    return;
  }
  const rows = sortWithStars(state.projectSessions.get(proj.id) || []);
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
    card.querySelector('.nav-item-col').addEventListener('click', () => resumeSession(s.id));
    card.querySelector('.star-btn').addEventListener('click', (e) => toggleStar(s.id, e));
    box.appendChild(card);
  }
}

function renderProjectLists() {
  const list = $('project-list');
  const chips = $('quick-projects');
  list.innerHTML = '';
  chips.innerHTML = '';

  for (const p of state.projects) {
    const isActive = state.activeProject?.id === p.id;
    const isExpanded = state.expandedProjectId === p.id;
    const isArea = (p.primary_path || '').includes('/20-areas/');

    const group = document.createElement('div');
    group.className = 'project-group' + (isExpanded ? ' expanded' : '');

    const btn = document.createElement('button');
    btn.className = 'nav-item' + (isActive ? ' active' : '');
    btn.innerHTML = `
      <div class="nav-item-col">
        <div class="nav-item-title">${escapeHtml(p.name)}</div>
        <div class="nav-item-sub">${escapeHtml(shortPath(p.primary_path || ''))}</div>
      </div>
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
            const row = document.createElement('div');
            row.className = 'project-session-row' + (state.activeStoredId === s.id ? ' active' : '');
            const title = s.title || s.preview || s.id;
            const starred = isStarred(s.id);
            row.innerHTML = `
              <span class="nav-item-title" style="flex:1;cursor:pointer">${escapeHtml(title)}</span>
              <button class="star-btn${starred ? ' starred' : ''}" aria-label="${starred ? 'Unstar' : 'Star'}">${starred ? '★' : '☆'}</button>
            `;
            row.querySelector('.nav-item-title').addEventListener('click', () => resumeSession(s.id));
            row.querySelector('.star-btn').addEventListener('click', (e) => toggleStar(s.id, e));
            sub.appendChild(row);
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
  const res = await rpc('session.list', { limit: 35 });
  state.sessions = res.sessions || [];
  renderSessionList();
}

function renderSessionList() {
  const list = $('session-list');
  list.innerHTML = '';
  for (const s of state.sessions) {
    const isActive = state.activeStoredId === s.id;
    const btn = document.createElement('button');
    btn.className = 'nav-item' + (isActive ? ' active' : '');
    const title = s.title || s.preview || s.id;
    btn.innerHTML = `
      <div class="nav-item-col">
        <div class="nav-item-title">${escapeHtml(title)}</div>
        <div class="nav-item-sub">${s.message_count || 0} msgs · ${escapeHtml(s.source || 'local')}</div>
      </div>
    `;
    btn.addEventListener('click', () => resumeSession(s.id));
    list.appendChild(btn);
  }
}

async function resumeSession(storedId) {
  closeOverlays();
  showToast('Opening session…');
  try {
    const res = await rpc('session.resume', { session_id: storedId });
    state.activeSessionId = res.session_id;
    state.activeStoredId = res.stored_session_id || storedId;
    state.sessionHasTurns = (res.messages || []).length > 0;
    if (res.info?.model) {
      state.currentModel = res.info.model;
      state.currentProvider = normalizeProviderSlug(res.info.provider || state.currentProvider);
      updateModelPill();
    }
    if (res.info?.project?.id) {
      const match = state.projects.find((p) => p.id === res.info.project.id);
      if (match) {
        state.activeProject = match;
        updateProjectUI();
        renderProjectLists();
      }
    }
    renderHistory(res.messages || []);
    renderSessionList();
  } catch (e) {
    showToast('Could not open session: ' + e.message, 3500);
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
    appendMessage(m.role, text, { model: m.model || '' });
  }
  scrollChatToBottom();
}

function startNewChat() {
  if (state.activeSessionId && state.connected) {
    rpc('session.close', { session_id: state.activeSessionId }).catch(() => {});
  }
  state.activeSessionId = null;
  state.activeStoredId = null;
  state.sessionHasTurns = false;
  state.streaming = false;
  clearPendingAttachments();
  $('messages').innerHTML = '';
  setHomeMode(true);
  $('action-banner').classList.add('hidden');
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

async function loadModelOptions(refresh = false) {
  const url = `/api/model/options${refresh ? '?refresh=true' : ''}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  state.providers = data.providers || [];

  const savedModel = localStorage.getItem('hm_model');
  const savedProv = localStorage.getItem('hm_provider');
  if (savedModel && savedProv) {
    state.currentModel = savedModel;
    state.currentProvider = savedProv;
  } else if (data.current_model) {
    state.currentModel = data.current_model;
    state.currentProvider = normalizeProviderSlug(data.current_provider || 'venice');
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
  state.currentProvider = providerSlug;
  state.currentModel = modelName;
  localStorage.setItem('hm_provider', providerSlug);
  localStorage.setItem('hm_model', modelName);
  updateModelPill();
  closeOverlays();

  if (state.activeSessionId && state.sessionHasTurns) {
    try {
      const res = await rpc('config.set', {
        session_id: state.activeSessionId,
        key: 'model',
        value: `${modelName} --provider ${providerSlug} --session`,
      });
      if (res?.confirm_required) {
        await rpc('config.set', {
          session_id: state.activeSessionId,
          key: 'model',
          value: `${modelName} --provider ${providerSlug} --session`,
          confirm_expensive_model: true,
        });
      }
      showToast(`Switched to ${modelName} (${providerDisplayName(providerSlug)})`);
    } catch (e) {
      showToast(`Model switch failed: ${e.message}`, 3500);
    }
  } else {
    // If a lazy un-turned session exists, close it so session.create uses the new model/provider directly
    if (state.activeSessionId) {
      rpc('session.close', { session_id: state.activeSessionId }).catch(() => {});
      state.activeSessionId = null;
    }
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
    if (file.size > 25 * 1024 * 1024) {
      showToast(`${file.name} exceeds 25 MB limit`, 3200);
      continue;
    }
    const isImage = (file.type || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(file.name);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const previewUrl = isImage ? URL.createObjectURL(file) : '';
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
    source: 'local',
    model: state.currentModel,
    provider: state.currentProvider,
  };
  if (cwd) params.cwd = cwd;
  const res = await rpc('session.create', params);
  state.activeSessionId = res.session_id;
  state.activeStoredId = res.stored_session_id;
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

    const speakBtn = document.createElement('button');
    speakBtn.className = 'msg-speak-btn';
    speakBtn.textContent = '🔊 Speak';
    speakBtn.addEventListener('click', () => speakText(wrap.dataset.rawText || text));
    metaEl.appendChild(speakBtn);
    wrap.appendChild(metaEl);
    wrap.dataset.rawText = text;
  }

  $('messages').appendChild(wrap);
  scrollChatToBottom();
  return wrap;
}

async function sendPrompt(rawText) {
  const text = (rawText ?? $('prompt-input').value).trim();
  const attachments = [...state.pendingAttachments];
  if ((!text && attachments.length === 0) || state.streaming) return;

  $('prompt-input').value = '';
  autoResizeInput();
  // Keep preview URLs alive for the rendered user bubble, clear tray state
  state.pendingAttachments = [];
  renderAttachTray();
  updateSendButtons();

  appendMessage('user', text, { attachments });
  state.streaming = true;
  state.streamBuffer = '';
  state.streamTools.clear();
  state.streamMsgEl = appendMessage('assistant', '', { model: `${providerDisplayName(state.currentProvider)} · ${state.currentModel}` });
  const thinkEl = state.streamMsgEl.querySelector('.thinking-line');
  thinkEl.textContent = attachments.length > 0 ? 'Uploading attachments…' : 'Thinking…';
  thinkEl.classList.remove('hidden');
  updateSendButtons();

  try {
    const sid = await ensureSession();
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
    await rpc('prompt.submit', { session_id: sid, text: finalPrompt });
  } catch (e) {
    finishStreamError(e.message);
  }
}

function handleGatewayEvent(ev) {
  const { type, session_id, payload } = ev;

  if (type === 'sessions.changed') {
    loadSessions().catch(() => {});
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
    scrollChatToBottom();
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
    const bubble = state.streamMsgEl.querySelector('.msg-bubble');
    bubble.innerHTML = renderMarkdown(state.streamBuffer);
    state.streamMsgEl.dataset.rawText = state.streamBuffer;
    scrollChatToBottom();
    return;
  }

  if (type === 'message.complete' && state.streamMsgEl) {
    const finalText = payload?.text || state.streamBuffer || '';
    const bubble = state.streamMsgEl.querySelector('.msg-bubble');
    bubble.innerHTML = renderMarkdown(finalText);
    state.streamMsgEl.dataset.rawText = finalText;
    state.streamMsgEl.querySelector('.thinking-line').classList.add('hidden');
    const usedModel = payload?.usage?.model || state.currentModel;
    state.streamMsgEl.querySelector('.msg-model-label').textContent = usedModel;

    state.streaming = false;
    state.streamMsgEl = null;
    updateSendButtons();
    scrollChatToBottom();

    if (state.voiceReadAloud && finalText.trim()) {
      speakText(finalText);
    }
    return;
  }

  if (type === 'error') {
    finishStreamError(payload?.message || payload?.error || 'Agent error');
  }
}

function finishStreamError(errText) {
  if (state.streamMsgEl) {
    state.streamMsgEl.querySelector('.thinking-line')?.classList.add('hidden');
    const bubble = state.streamMsgEl.querySelector('.msg-bubble');
    bubble.innerHTML = `<p style="color:var(--err)">Error: ${escapeHtml(errText)}</p>`;
  } else {
    showToast('Error: ' + errText, 4000);
  }
  state.streaming = false;
  state.streamMsgEl = null;
  updateSendButtons();
}

function handleServerRequest(msg) {
  // Handle approval requests from Hermes gateway
  const banner = $('action-banner');
  const method = msg.method || '';
  const p = msg.params || {};
  if (method.includes('approval')) {
    banner.innerHTML = `
      <div class="action-title">Approval Needed</div>
      <div class="action-body">${escapeHtml(p.command || p.description || JSON.stringify(p))}</div>
      <div class="action-buttons">
        <button class="pill-btn primary" id="act-allow">Allow Once</button>
        <button class="pill-btn" id="act-session">Allow Session</button>
        <button class="pill-btn" id="act-deny">Deny</button>
      </div>
    `;
    banner.classList.remove('hidden');
    const respond = (choice) => {
      banner.classList.add('hidden');
      state.ws?.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { choice } }));
    };
    $('act-allow').onclick = () => respond('once');
    $('act-session').onclick = () => respond('session');
    $('act-deny').onclick = () => respond('deny');
  }
}

async function interruptTurn() {
  if (!state.activeSessionId) return;
  try {
    await rpc('session.interrupt', { session_id: state.activeSessionId });
    showToast('Interrupted');
  } catch (e) {
    showToast('Interrupt failed: ' + e.message);
  }
}

// ── Voice: Hermes STT (/api/audio/transcribe) + TTS (/api/audio/speak) ─
async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Microphone requires HTTPS (Tailscale Serve)');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
    showToast('Mic permission denied or unavailable', 3000);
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
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onloadend = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
  try {
    const res = await fetch('/api/audio/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data_url: dataUrl, mime_type: blob.type || 'audio/mp4' }),
    });
    const d = await res.json();
    if (!res.ok || !d.transcript) {
      throw new Error(d.detail || d.error || 'No speech detected');
    }
    const input = $('prompt-input');
    input.value = (input.value ? input.value + ' ' : '') + d.transcript.trim();
    autoResizeInput();
    updateSendButtons();
    showToast('Transcribed');
    if (state.voiceReadAloud) {
      // In voice mode, auto-send immediately for hands-free flow
      sendPrompt();
    }
  } catch (e) {
    showToast('Transcription failed: ' + e.message, 3500);
  }
}

async function speakText(rawText) {
  // Strip markdown syntax for cleaner speech
  const clean = String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' code block omitted. ')
    .replace(/[`*_#>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim()
    .slice(0, 2800);
  if (!clean) return;

  try {
    if (state.audioPlayer) {
      state.audioPlayer.pause();
      state.audioPlayer = null;
    }
    const res = await fetch('/api/audio/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clean }),
    });
    const d = await res.json();
    if (!res.ok || !d.data_url) throw new Error(d.detail || 'TTS failed');
    const audio = new Audio(d.data_url);
    state.audioPlayer = audio;
    await audio.play();
  } catch (e) {
    showToast('Voice playback failed: ' + e.message, 3000);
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
            resEl.className = 'mcp-result ok';
            resEl.innerHTML = `Opening OAuth… <a href="${escapeHtml(authUrl)}" target="_blank" rel="noopener">Tap here if Safari didn't open</a>`;
            window.open(authUrl, '_blank', 'noopener');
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
  $('drawer-backdrop').classList.remove('hidden');
  $('drawer').classList.remove('hidden');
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
  $('btn-send').disabled = (!hasText && !hasAttach) || state.streaming;
  $('btn-send').classList.toggle('hidden', state.streaming);
  $('btn-stop').classList.toggle('hidden', !state.streaming);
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
    showToast(state.voiceReadAloud ? 'Hermes Voice ON (replies read aloud)' : 'Hermes Voice OFF');
  };

  $('btn-new-chat').onclick = startNewChat;

  const input = $('prompt-input');
  input.addEventListener('input', () => { autoResizeInput(); updateSendButtons(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 700) {
      e.preventDefault();
      sendPrompt();
    }
  });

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
