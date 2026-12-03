'use strict';

/* ============================================================
 * TraeDeck 移动端 PWA
 * 纯原生 ES module，无外部依赖；数据来自本机 TraeDeck 守护进程。
 * ============================================================ */

const MACHINES_KEY = 'traedeck.machines';
const SELECTED_KEY = 'traedeck.selected';
const PROJECTS_TTL = 30_000;

const STATUS_LABEL = {
  queued: '排队中',
  running: '运行中',
  idle: '空闲',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
};

const TOOL_STATUS_LABEL = {
  pending: '等待',
  running: '执行中',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
};

const BACKENDS = [
  { id: 'acp', label: 'acp（稳定，推荐）' },
  { id: 'exec', label: 'exec（简化，无逐次审批）' },
  { id: 'desktop-read', label: 'desktop-read（只读）', disabled: true },
  { id: 'desktop-extension', label: 'desktop-extension（实验）' },
  { id: 'desktop-cdp', label: 'desktop-cdp（实验）' },
];

const EXPERIMENTAL_BACKENDS = new Set(['desktop-extension', 'desktop-cdp']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

const state = {
  machines: [],
  selectedId: null,
  view: 'tasks',
  machineCache: {},
  ping: {},
  adapters: [],
  tasks: [],
  tasksError: null,
  filter: 'all',
  peers: [],
  detail: null,
  diff: null,
  resumable: [],
  projects: [],
  projectsAt: 0,
  rotateSupport: {},
};

const wsState = {
  socket: null,
  status: 'off',
  attempt: 0,
  reconnectTimer: null,
  pollTimer: null,
};

/* ---------------- 基础工具 ---------------- */

function $(selector, root = document) {
  return root.querySelector(selector);
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null) continue;
    if (key === 'class') {
      node.className = value;
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'dataset') {
      Object.assign(node.dataset, value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === false) {
      continue;
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function uid() {
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeBaseUrl(input) {
  let value = String(input || '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  return value.replace(/\/+$/, '');
}

function safeHost(baseUrl) {
  try {
    return new URL(normalizeBaseUrl(baseUrl)).host;
  } catch {
    return baseUrl;
  }
}

function machineLabel(machine) {
  if (!machine) return '未选择机器';
  return machine.name || safeHost(machine.baseUrl) || '机器';
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function fmtTime(ts) {
  if (!ts) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function stringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function show(node) {
  if (node) node.classList.remove('hidden');
}

function hide(node) {
  if (node) node.classList.add('hidden');
}

/* ---------------- Toast ---------------- */

function toast(message, type = 'info', ms = 3500) {
  const box = $('#toasts');
  if (!box) return;
  const node = el('div', { class: `toast ${type}` }, message);
  box.append(node);
  window.setTimeout(() => {
    node.classList.add('out');
    window.setTimeout(() => node.remove(), 260);
  }, ms);
}

/* ---------------- 机器存储 ---------------- */

function loadMachines() {
  try {
    const raw = JSON.parse(localStorage.getItem(MACHINES_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => item && item.baseUrl && item.token)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : uid(),
        name: typeof item.name === 'string' ? item.name : '',
        baseUrl: normalizeBaseUrl(item.baseUrl),
        token: String(item.token),
      }));
  } catch {
    return [];
  }
}

function saveMachines() {
  localStorage.setItem(MACHINES_KEY, JSON.stringify(state.machines));
}

function currentMachine() {
  return state.machines.find((m) => m.id === state.selectedId) || state.machines[0] || null;
}

function addMachine({ baseUrl, token, name }) {
  const normalized = normalizeBaseUrl(baseUrl);
  const cleanToken = String(token || '').trim();
  if (!normalized) throw new Error('请填写机器地址');
  if (!cleanToken) throw new Error('请填写访问 token');

  let machine = state.machines.find((m) => normalizeBaseUrl(m.baseUrl) === normalized);
  if (machine) {
    machine.token = cleanToken;
    if (name) machine.name = name;
  } else {
    machine = {
      id: uid(),
      name: name || safeHost(normalized),
      baseUrl: normalized,
      token: cleanToken,
    };
    state.machines.push(machine);
  }
  if (!state.selectedId) state.selectedId = machine.id;
  saveMachines();
  localStorage.setItem(SELECTED_KEY, state.selectedId);
  return machine;
}

/* ---------------- API ---------------- */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function parseBody(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request(machine, path, options = {}) {
  if (!machine) throw new ApiError('尚未添加机器', 0);
  const url = `${normalizeBaseUrl(machine.baseUrl)}${path}`;
  const headers = { Authorization: `Bearer ${machine.token}` };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), options.timeout ?? 15_000);
  const started = performance.now();

  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body,
      cache: 'no-store',
      signal: controller.signal,
    });
    const latency = Math.round(performance.now() - started);
    const data = parseBody(await response.text());

    if (!response.ok) {
      const message =
        (data && typeof data === 'object' && data.error) ||
        (typeof data === 'string' && data) ||
        `HTTP ${response.status}`;
      state.ping[machine.id] = { ok: false, latency, at: Date.now(), error: message };
      throw new ApiError(message, response.status);
    }

    state.ping[machine.id] = { ok: true, latency, at: Date.now() };
    return { data, latency, status: response.status };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const message =
      error && error.name === 'AbortError'
        ? '请求超时'
        : (error && error.message) || '网络请求失败';
    state.ping[machine.id] = { ok: false, at: Date.now(), error: message };
    throw new ApiError(message, 0);
  } finally {
    window.clearTimeout(timer);
  }
}

async function api(path, options) {
  const machine = currentMachine();
  if (!machine) throw new ApiError('尚未添加机器', 0);
  const { data } = await request(machine, path, options);
  return data;
}

async function publicPair(baseUrl, code) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('请填写机器地址');
  let response;
  try {
    response = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
  } catch {
    throw new Error('无法连接该地址');
  }
  const data = parseBody(await response.text());
  if (!response.ok) {
    throw new Error((data && data.error) || `配对失败（HTTP ${response.status}）`);
  }
  return data;
}

/* ---------------- WebSocket 与轮询 ---------------- */

function setConn(status) {
  wsState.status = status;
  const dot = $('#connDot');
  const text = $('#connText');
  if (dot) dot.className = `dot ${status}`;
  if (text) {
    text.textContent = status === 'on' ? '在线' : status === 'connecting' ? '连接中…' : '离线';
  }
}

function wsEndpoint(machine) {
  const url = new URL(normalizeBaseUrl(machine.baseUrl));
  const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${url.host}/ws?token=${encodeURIComponent(machine.token)}`;
}

function connectWs() {
  if (wsState.reconnectTimer) {
    window.clearTimeout(wsState.reconnectTimer);
    wsState.reconnectTimer = null;
  }
  if (wsState.socket) {
    const previous = wsState.socket;
    wsState.socket = null;
    try {
      previous.close();
    } catch {
      /* 忽略重复关闭 */
    }
  }

  const machine = currentMachine();
  if (!machine) {
    stopPolling();
    setConn('off');
    return;
  }

  let socket;
  try {
    socket = new WebSocket(wsEndpoint(machine));
  } catch {
    setConn('off');
    startPolling();
    scheduleReconnect();
    return;
  }

  wsState.socket = socket;
  setConn('connecting');

  socket.addEventListener('open', () => {
    if (wsState.socket !== socket) return;
    wsState.attempt = 0;
    setConn('on');
    stopPolling();
    refreshTasks(true);
  });

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handleWsMessage(message);
  });

  socket.addEventListener('close', () => {
    if (wsState.socket !== socket) return;
    wsState.socket = null;
    setConn('off');
    startPolling();
    scheduleReconnect();
  });

  socket.addEventListener('error', () => {
    try {
      socket.close();
    } catch {
      /* 忽略 */
    }
  });
}

function scheduleReconnect() {
  if (wsState.reconnectTimer) return;
  if (!currentMachine()) return;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(wsState.attempt, 5));
  wsState.attempt += 1;
  wsState.reconnectTimer = window.setTimeout(() => {
    wsState.reconnectTimer = null;
    connectWs();
  }, delay);
}

function startPolling() {
  if (wsState.pollTimer) return;
  wsState.pollTimer = window.setInterval(() => {
    refreshTasks(true);
    if (state.detail) refreshDetail(true);
  }, 3000);
}

function stopPolling() {
  if (wsState.pollTimer) {
    window.clearInterval(wsState.pollTimer);
    wsState.pollTimer = null;
  }
}

function handleWsMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'hello') {
    if (message.machine) {
      state.liveMachine = message.machine;
      updateHeader();
    }
    return;
  }

  if (message.type === 'adapters') {
    state.adapters = Array.isArray(message.adapters) ? message.adapters : [];
    const machine = currentMachine();
    if (machine && state.machineCache[machine.id] && state.machineCache[machine.id].info) {
      state.machineCache[machine.id].info.adapters = state.adapters;
    }
    buildBackendOptions();
    if (state.view === 'machines') renderMachines();
    if (state.detail) updateComposer();
    return;
  }

  if (message.type === 'task' && message.task) {
    upsertTask(message.task);
    return;
  }

  if (message.type === 'event' && message.event && message.taskId) {
    handleLiveEvent(message.taskId, message.event);
  }
}

/* ---------------- 启动与视图切换 ---------------- */

function consumeHash() {
  const raw = location.hash.replace(/^#/, '');
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const token = params.get('token');
  if (!token) return null;

  const baseUrl = params.get('url') || location.origin;
  let machine;
  try {
    machine = addMachine({ baseUrl, token, name: '' });
  } catch {
    return null;
  }
  state.selectedId = machine.id;
  localStorage.setItem(SELECTED_KEY, machine.id);
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  return machine;
}

function boot() {
  state.machines = loadMachines();
  const hashMachine = consumeHash();

  const stored = localStorage.getItem(SELECTED_KEY);
  if (hashMachine) {
    state.selectedId = hashMachine.id;
  } else if (stored && state.machines.some((m) => m.id === stored)) {
    state.selectedId = stored;
  } else {
    state.selectedId = state.machines[0] ? state.machines[0].id : null;
  }

  bind();
  buildBackendOptions();
  renderAll();

  if (currentMachine()) {
    connectWs();
    loadMachine();
    loadProjects().catch(() => {});
  } else {
    setConn('off');
  }

  registerServiceWorker();
}

function renderAll() {
  updateHeader();
  switchView(state.view);
}

function switchView(view) {
  if (!['machines', 'tasks', 'settings'].includes(view)) return;
  state.view = view;

  for (const section of document.querySelectorAll('.view')) {
    section.classList.toggle('hidden', section.id !== `view-${view}`);
  }
  for (const button of document.querySelectorAll('.tabbar button')) {
    button.classList.toggle('active', button.dataset.view === view);
  }

  if (view === 'machines') {
    renderMachines();
    loadAllMachineInfo();
  } else if (view === 'tasks') {
    renderTasks();
    refreshTasks(true);
    ensureProjects().catch(() => {});
  } else if (view === 'settings') {
    renderSettings();
  }
}

function updateHeader() {
  const name = $('#msName');
  if (name) name.textContent = machineLabel(currentMachine());
  renderMachineMenu();
}

function resetPerMachineCaches() {
  state.projects = [];
  state.projectsAt = 0;
  state.resumable = [];
}

function selectMachine(id) {
  if (id === state.selectedId) return;
  if (!state.machines.some((m) => m.id === id)) return;

  state.selectedId = id;
  localStorage.setItem(SELECTED_KEY, id);
  state.tasks = [];
  state.tasksError = null;
  state.adapters = [];
  state.detail = null;
  state.diff = null;
  state.peers = [];
  resetPerMachineCaches();

  closeDetail();
  closeDiff();
  connectWs();
  switchView('tasks');
  loadMachine();
}

/* ---------------- 机器视图 ---------------- */

function machineStatusText(machine) {
  const cached = state.machineCache[machine.id];
  const ping = state.ping[machine.id];
  if (cached && cached.error) return `不可达：${cached.error}`;
  if (ping && ping.ok && ping.latency !== undefined) return `在线 · ${ping.latency} ms`;
  if (cached && cached.info) return '在线';
  return '未检测';
}

async function loadAllMachineInfo() {
  if (!state.machines.length) return;
  await Promise.all(
    state.machines.map(async (machine) => {
      try {
        const { data, latency } = await request(machine, '/api/machine');
        state.machineCache[machine.id] = { info: data, latency, at: Date.now() };
        if (data && data.name && machine.name !== data.name) {
          machine.name = data.name;
          saveMachines();
        }
      } catch (error) {
        state.machineCache[machine.id] = { error: error.message, at: Date.now() };
      }
    }),
  );
  if (state.view === 'machines') renderMachines();
  updateHeader();
}

async function loadMachine() {
  const machine = currentMachine();
  if (!machine) return null;
  try {
    const { data, latency } = await request(machine, '/api/machine');
    if (currentMachine() !== machine) return null;
    state.machineCache[machine.id] = { info: data, latency, at: Date.now() };
    state.adapters = Array.isArray(data.adapters) ? data.adapters : [];
    if (data.name && machine.name !== data.name) {
      machine.name = data.name;
      saveMachines();
    }
    updateHeader();
    buildBackendOptions();
    if (state.view === 'machines') renderMachines();
    return data;
  } catch (error) {
    state.machineCache[machine.id] = { error: error.message, at: Date.now() };
    updateHeader();
    if (state.view === 'machines') renderMachines();
    return null;
  }
}

function renderMachines() {
  const box = $('#machineList');
  if (!box) return;
  box.replaceChildren();

  if (!state.machines.length) {
    box.append(
      emptyState(
        '还没有机器',
        '在下方填写地址与 token，或用终端二维码打开本页面自动添加。',
      ),
    );
    return;
  }

  for (const machine of state.machines) {
    const cached = state.machineCache[machine.id] || {};
    const info = cached.info;
    const ping = state.ping[machine.id];
    const online = Boolean((ping && ping.ok) || info);
    const card = el('div', {
      class: `card machine-card${machine.id === state.selectedId ? ' current' : ''}`,
    });

    const head = el('div', { class: 'machine-head' }, [
      el('span', { class: `dot ${online ? 'on' : 'off'}` }),
      el('span', { class: 'machine-name' }, machineLabel(machine)),
      machine.id === state.selectedId ? el('span', { class: 'chip active' }, '当前') : null,
    ]);
    card.append(head);
    card.append(el('div', { class: 'machine-url' }, machine.baseUrl));

    const meta = el('div', { class: 'machine-meta' });
    if (info) {
      meta.append(el('span', {}, `平台 ${info.platform || '未知'}`));
      meta.append(el('span', {}, `版本 ${info.version || '—'}`));
    }
    meta.append(el('span', {}, machineStatusText(machine)));
    card.append(meta);

    const adapters = info && Array.isArray(info.adapters) ? info.adapters : [];
    if (adapters.length) {
      const chips = el('div', { class: 'chips small' });
      for (const adapter of adapters) {
        chips.append(
          el(
            'span',
            {
              class: `chip${adapter.available ? ' ok' : ''}`,
              title: adapter.reason || (adapter.available ? '可用' : '不可用'),
            },
            `${adapter.id}${adapter.available ? '' : '（不可用）'}`,
          ),
        );
      }
      card.append(chips);
    }

    const actions = el('div', { class: 'machine-actions' });
    if (machine.id !== state.selectedId) {
      actions.append(
        el(
          'button',
          {
            class: 'btn primary small',
            type: 'button',
            onclick: () => selectMachine(machine.id),
          },
          '使用',
        ),
      );
    }
    actions.append(
      el(
        'button',
        {
          class: 'btn danger small',
          type: 'button',
          onclick: () => removeMachine(machine),
        },
        '移除',
      ),
    );
    card.append(actions);

    box.append(card);
  }
}

function removeMachine(machine) {
  if (!window.confirm(`移除机器「${machineLabel(machine)}」？`)) return;
  state.machines = state.machines.filter((m) => m.id !== machine.id);
  delete state.machineCache[machine.id];
  delete state.ping[machine.id];
  saveMachines();

  if (state.selectedId === machine.id) {
    state.selectedId = state.machines[0] ? state.machines[0].id : null;
    if (state.selectedId) localStorage.setItem(SELECTED_KEY, state.selectedId);
    else localStorage.removeItem(SELECTED_KEY);
    state.adapters = [];
    state.tasks = [];
    state.detail = null;
    closeDetail();
    closeDiff();
    if (state.selectedId) {
      connectWs();
      loadMachine();
    } else {
      connectWs();
      setConn('off');
    }
  }

  renderAll();
  toast('已移除机器');
}

async function onAddMachine(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;

  const baseUrl = $('#addBaseUrl').value;
  const token = $('#addToken').value;

  button.disabled = true;
  try {
    const machine = addMachine({ baseUrl, token });
    state.selectedId = machine.id;
    localStorage.setItem(SELECTED_KEY, machine.id);
    resetPerMachineCaches();
    form.reset();
    toast('机器已添加');
    renderAll();
    connectWs();
    await loadMachine();
    await refreshTasks(true);
    switchView('tasks');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function onDiscover() {
  const button = $('#discoverBtn');
  if (button.disabled) return;
  if (!currentMachine()) {
    toast('请先添加并选择一台机器', 'error');
    return;
  }

  const original = button.textContent;
  button.disabled = true;
  button.textContent = '发现中…';
  try {
    const peers = await api('/api/peers');
    state.peers = Array.isArray(peers) ? peers : [];
    renderPeers();
    if (!state.peers.length) toast('未发现其他机器');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function renderPeers() {
  const box = $('#peersList');
  if (!box) return;
  box.replaceChildren();

  if (!state.peers.length) {
    box.append(el('p', { class: 'hint' }, '暂无发现结果。'));
    return;
  }

  for (const peer of state.peers) {
    if (!peer || typeof peer !== 'object') continue;
    const host = typeof peer.host === 'string' ? peer.host : '';
    const port = peer.port !== undefined ? peer.port : '';
    const baseUrl =
      peer.baseUrl ||
      peer.url ||
      (host ? `http://${host}${port ? `:${port}` : ''}` : '');

    const card = el('div', { class: 'peer-card' });
    const info = el('div', { class: 'grow' }, [
      el('div', { class: 'peer-name' }, peer.name || host || peer.id || '未知设备'),
      el('div', { class: 'hint' }, baseUrl || '地址未知'),
    ]);
    card.append(info);

    if (baseUrl) {
      card.append(
        el(
          'button',
          {
            class: 'btn ghost small',
            type: 'button',
            onclick: () => prefillPeer(baseUrl),
          },
          '添加',
        ),
      );
    }
    box.append(card);
  }
}

function prefillPeer(baseUrl) {
  const baseInput = $('#addBaseUrl');
  const tokenInput = $('#addToken');
  if (baseInput) baseInput.value = baseUrl;
  if (tokenInput) tokenInput.focus();
  toast('请粘贴该机器的 token，或改用扫码配对');
  const form = $('#addMachineForm');
  if (form) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------------- 项目 ---------------- */

async function loadProjects(force = false) {
  if (!force && state.projects.length && Date.now() - state.projectsAt < PROJECTS_TTL) {
    return state.projects;
  }
  const data = await api('/api/projects');
  state.projects = Array.isArray(data) ? data : [];
  state.projectsAt = Date.now();
  return state.projects;
}

async function ensureProjects() {
  ensureProjects.loading = ensureProjects.loading || loadProjects();
  try {
    return await ensureProjects.loading;
  } finally {
    ensureProjects.loading = null;
  }
}

function fillProjectSelect(select, projects, placeholder = '选择项目') {
  if (!select) return;
  select.replaceChildren(new Option(placeholder, ''));
  for (const project of projects) {
    const branch = project.isGit ? ` · ${project.branch || 'git'}` : '';
    select.append(new Option(`${project.name || project.path}${branch}`, project.path));
  }
}

/* ---------------- 任务列表 ---------------- */

function renderTasks() {
  const list = $('#taskList');
  if (!list) return;
  list.replaceChildren();

  if (!currentMachine()) {
    list.append(
      emptyState('尚未添加机器', '添加并配对一台机器后才能查看任务。', '去添加机器', () =>
        switchView('machines'),
      ),
    );
    return;
  }

  if (state.tasksError) {
    list.append(el('div', { class: 'banner error' }, state.tasksError));
  }

  if (!state.tasks.length) {
    if (!state.tasksError) {
      list.append(
        emptyState(
          '暂无任务',
          state.filter === 'desktop'
            ? '还没有检测到桌面 Trae 任务。'
            : '当前机器没有可观察的任务，可以新建一个。',
        ),
      );
    }
    return;
  }

  const sorted = [...state.tasks].sort((a, b) => {
    const pa = a.status === 'running' ? 0 : a.status === 'queued' ? 1 : 2;
    const pb = b.status === 'running' ? 0 : b.status === 'queued' ? 1 : 2;
    if (pa !== pb) return pa - pb;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  for (const task of sorted) {
    list.append(taskCard(task));
  }
}

function taskCard(task) {
  const active = task.status === 'running' || task.status === 'queued';
  const card = el('button', {
    class: `task-card${active ? ' active' : ''}`,
    type: 'button',
    onclick: () => openDetail(task.id),
  });

  const badges = el('div', { class: 'task-badges' }, [
    el('span', { class: `chip status-${task.status}` }, STATUS_LABEL[task.status] || task.status),
    el('span', { class: 'chip' }, task.source === 'desktop' ? '桌面' : 'traecli'),
    el('span', { class: 'chip' }, task.backend || '—'),
    task.experimental ? el('span', { class: 'chip status-queued' }, '实验') : null,
  ]);
  card.append(badges);
  card.append(el('div', { class: 'task-title' }, task.title || '未命名任务'));

  const meta = el('div', { class: 'task-meta' }, [
    el('span', {}, `更新 ${relTime(task.updatedAt)}`),
    el('span', {}, fmtTime(task.updatedAt)),
  ]);
  card.append(meta);

  if (task.lastText) {
    card.append(el('div', { class: 'task-text' }, task.lastText));
  }
  if (task.error) {
    card.append(el('div', { class: 'task-error' }, task.error));
  }

  return card;
}

async function refreshTasks(silent = false) {
  const machine = currentMachine();
  if (!machine) {
    state.tasks = [];
    state.tasksError = null;
    renderTasks();
    return;
  }

  const query = state.filter === 'all' ? '' : `?source=${encodeURIComponent(state.filter)}`;
  try {
    const data = await api(`/api/tasks${query}`);
    if (machine !== currentMachine()) return;
    state.tasks = Array.isArray(data) ? data : [];
    state.tasksError = null;
  } catch (error) {
    if (machine !== currentMachine()) return;
    state.tasksError = error.message;
    if (!silent) toast(error.message, 'error');
  }
  renderTasks();
}

function upsertTask(task) {
  if (!task || !task.id) return;
  const index = state.tasks.findIndex((item) => item.id === task.id);
  if (index >= 0) {
    state.tasks[index] = task;
  } else if (state.filter === 'all' || task.source === state.filter) {
    state.tasks.unshift(task);
  }

  if (state.view === 'tasks') renderTasks();

  const detail = state.detail;
  if (detail && detail.id === task.id) {
    detail.task = Object.assign({}, detail.task, task);
    renderDetailMeta();
    updateComposer();
  }
}

function toggleNewTaskForm() {
  const form = $('#newTaskForm');
  if (!form) return;
  const willShow = form.classList.contains('hidden');
  form.classList.toggle('hidden', !willShow);
  if (willShow) {
    buildBackendOptions();
    updateBackendHint();
    loadProjects()
      .then((projects) => {
        fillProjectSelect($('#projectSelect'), projects, '选择项目');
      })
      .catch((error) => toast(error.message, 'error'));
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function buildBackendOptions() {
  const select = $('#backendSelect');
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();

  for (const backend of BACKENDS) {
    const adapter = state.adapters.find((item) => item.id === backend.id);
    const unavailable = Boolean(adapter && adapter.available === false);
    const disabled = Boolean(backend.disabled || unavailable);
    const suffix = unavailable ? `（不可用：${adapter.reason || '未检测到'}）` : '';
    select.append(
      new Option(`${backend.label}${suffix}`, backend.id, false, previous === backend.id),
    );
    if (disabled) select.lastElementChild.disabled = true;
  }

  if (!select.value) {
    const firstEnabled = [...select.options].find((option) => !option.disabled);
    if (firstEnabled) select.value = firstEnabled.value;
  }
}

function updateBackendHint() {
  const select = $('#backendSelect');
  const hint = $('#backendHint');
  if (!select || !hint) return;

  const backend = select.value;
  if (backend === 'exec') {
    hint.textContent = 'exec 模式无逐次审批授权，命令会直接执行，请谨慎下发。';
    show(hint);
  } else if (EXPERIMENTAL_BACKENDS.has(backend)) {
    hint.textContent = '实验性后端：依赖非官方接口，可能随 Trae 升级失效，下发前需要二次确认。';
    show(hint);
  } else {
    hide(hint);
  }
}

async function onCreateTask(event) {
  event.preventDefault();
  if (!currentMachine()) {
    toast('请先添加机器', 'error');
    return;
  }

  const projectPath = $('#projectSelect').value;
  const prompt = $('#taskPrompt').value.trim();
  const backend = $('#backendSelect').value || 'acp';

  if (!projectPath) {
    toast('请选择项目', 'error');
    return;
  }
  if (!prompt) {
    toast('请输入任务内容', 'error');
    return;
  }
  if (
    EXPERIMENTAL_BACKENDS.has(backend) &&
    !window.confirm(
      `「${backend}」为实验性桌面后端，依赖非官方接口，可能随 Trae 升级失效。确认继续下发？`,
    )
  ) {
    return;
  }

  const button = $('#createTaskBtn');
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = '下发中…';

  try {
    const task = await api('/api/tasks', {
      method: 'POST',
      body: { projectPath, prompt, backend },
    });
    toast('任务已创建', 'success');
    $('#taskPrompt').value = '';
    hide($('#newTaskForm'));
    await refreshTasks(true);
    if (task && task.id) openDetail(task.id);
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = '下发任务';
  }
}

/* ---------------- 任务详情 ---------------- */

function showDetailPanel(visible) {
  const panel = $('#detailPanel');
  if (!panel) return;
  panel.classList.toggle('hidden', !visible);
  panel.setAttribute('aria-hidden', visible ? 'false' : 'true');
}

function closeDetail() {
  state.detail = null;
  showDetailPanel(false);
  if (state.view === 'tasks') refreshTasks(true);
}

async function openDetail(id) {
  if (!id) return;
  state.detail = {
    id,
    task: null,
    events: [],
    decided: new Set(),
    loading: true,
    error: null,
    stick: true,
  };
  showDetailPanel(true);
  renderDetail();
  await refreshDetail(false);
}

async function refreshDetail(silent) {
  const detail = state.detail;
  if (!detail) return;
  try {
    const { data } = await request(
      currentMachine(),
      `/api/tasks/${encodeURIComponent(detail.id)}`,
    );
    if (state.detail !== detail) return;
    detail.task = data.task || null;
    detail.events = Array.isArray(data.events) ? data.events : [];
    detail.error = null;
  } catch (error) {
    if (state.detail !== detail) return;
    detail.error = error.message;
    if (!silent) toast(error.message, 'error');
  } finally {
    if (state.detail === detail) detail.loading = false;
  }
  if (state.detail === detail) renderDetail();
}

function renderDetail() {
  const detail = state.detail;
  if (!detail) return;

  $('#detailTitle').textContent = (detail.task && detail.task.title) || detail.id;
  renderDetailMeta();

  const errorBox = $('#detailError');
  if (detail.error) {
    errorBox.textContent = detail.error;
    show(errorBox);
  } else {
    hide(errorBox);
  }

  const feed = $('#detailFeed');
  const previousTop = feed.scrollTop;
  feed.replaceChildren();
  if (!detail.events.length) {
    feed.append(
      el(
        'p',
        { class: 'hint center' },
        detail.loading ? '加载中…' : detail.task ? '暂无事件' : '等待任务数据…',
      ),
    );
  } else {
    const fragment = document.createDocumentFragment();
    for (const event of detail.events) {
      fragment.append(renderEvent(event, detail));
    }
    feed.append(fragment);
  }

  updateComposer();
  if (detail.stick) scrollFeedBottom();
  else feed.scrollTop = previousTop;
}

function renderDetailMeta() {
  const detail = state.detail;
  const meta = $('#detailMeta');
  if (!detail || !meta) return;
  meta.replaceChildren();

  const task = detail.task;
  const cancel = $('#detailCancel');
  const diffButton = $('#detailDiff');

  if (!task) {
    if (cancel) cancel.classList.add('hidden');
    if (diffButton) diffButton.disabled = true;
    return;
  }

  meta.append(
    el('span', { class: `chip status-${task.status}` }, STATUS_LABEL[task.status] || task.status),
  );
  meta.append(el('span', { class: 'chip' }, task.source === 'desktop' ? '桌面' : 'traecli'));
  meta.append(el('span', { class: 'chip' }, task.backend || '—'));
  if (task.projectPath) {
    meta.append(el('span', { class: 'chip' }, task.projectPath.split('/').filter(Boolean).pop() || ''));
  }

  if (cancel) {
    const cancellable = task.status === 'running' || task.status === 'queued';
    cancel.classList.toggle('hidden', !cancellable);
  }

  if (diffButton) diffButton.disabled = !task.projectPath;
}

function sendCapability(task) {
  if (!task) return { allowed: false, reason: '任务未加载' };
  const adapter = state.adapters.find((item) => item.id === task.backend);
  if (!adapter) {
    return { allowed: false, reason: '尚未获取该机器的适配器能力' };
  }
  if (!adapter.capabilities || adapter.capabilities.send !== true) {
    return { allowed: false, reason: '该适配器不支持继续对话' };
  }
  return { allowed: true, reason: '' };
}

function updateComposer() {
  const detail = state.detail;
  const input = $('#detailInput');
  const send = $('#detailSend');
  const hint = $('#composerHint');
  if (!detail || !input || !send || !hint) return;

  const capability = sendCapability(detail.task);
  input.disabled = !capability.allowed;
  send.disabled = !capability.allowed;

  if (capability.allowed) {
    hide(hint);
  } else {
    hint.textContent = `无法继续对话：${capability.reason}`;
    show(hint);
  }
}

function renderEvent(event, detail) {
  if (!event || typeof event !== 'object') {
    return el('div', { class: 'hint' }, '未知事件');
  }

  switch (event.type) {
    case 'message': {
      const role = event.role === 'user' ? 'user' : 'assistant';
      return el('div', { class: `msg ${role}` }, [
        el('div', { class: 'msg-role' }, role === 'user' ? '你' : 'Trae'),
        el('div', {}, event.text || ''),
      ]);
    }

    case 'thought':
      return el('details', { class: 'thought' }, [
        el('summary', {}, '思考'),
        el('div', { class: 'pre' }, event.text || ''),
      ]);

    case 'tool_call': {
      const status = event.status || 'pending';
      const card = el('div', { class: `tool status-${status}` });
      card.append(
        el('div', { class: 'tool-head' }, [
          el('span', { class: 'tool-name' }, event.name || '工具调用'),
          el('span', { class: `chip status-${status}` }, TOOL_STATUS_LABEL[status] || status),
        ]),
      );

      if (event.input !== undefined) {
        card.append(
          el('details', { class: 'tool-io' }, [
            el('summary', {}, '输入'),
            el('pre', { class: 'pre' }, stringify(event.input)),
          ]),
        );
      }
      if (event.output) {
        card.append(
          el('details', { class: 'tool-io' }, [
            el('summary', {}, '输出'),
            el('pre', { class: 'pre' }, String(event.output)),
          ]),
        );
      }
      if (event.diff) {
        const block = el('div', { class: 'diff-block' });
        renderPatchLines(block, event.diff);
        card.append(block);
      }
      return card;
    }

    case 'plan': {
      const items = Array.isArray(event.items) ? event.items : [];
      const card = el('div', { class: 'plan' }, [el('div', { class: 'plan-title' }, '计划')]);
      for (const item of items) {
        const status = item.status || 'pending';
        const icon =
          status === 'completed' ? '✓' : status === 'in_progress' ? '◐' : status === 'failed' ? '✕' : '○';
        card.append(el('div', { class: `plan-item ${status}` }, `${icon} ${item.text || ''}`));
      }
      return card;
    }

    case 'status':
      return el('div', { class: 'divider' }, `状态：${STATUS_LABEL[event.status] || event.status}`);

    case 'usage': {
      const parts = [];
      if (event.inputTokens !== undefined) parts.push(`输入 ${event.inputTokens}`);
      if (event.outputTokens !== undefined) parts.push(`输出 ${event.outputTokens}`);
      if (event.totalTokens !== undefined) parts.push(`总计 ${event.totalTokens}`);
      return el('div', { class: 'meta-line usage' }, parts.join(' · ') || 'usage');
    }

    case 'permission':
      return renderPermission(event, detail);

    case 'error':
      return el('div', { class: 'banner error' }, event.message || '发生错误');

    default:
      return el('div', { class: 'meta-line' }, event.type || '事件');
  }
}

function renderPermission(event, detail) {
  const requestId = event.requestId || '';
  const decided = detail && detail.decided && detail.decided.has(requestId);

  const card = el('div', { class: 'perm' }, [
    el('div', { class: 'perm-title' }, event.title || '需要授权'),
    el('div', { class: 'hint' }, event.kind || ''),
  ]);

  if (decided) {
    card.append(el('span', { class: 'chip ok' }, '已处理'));
    return card;
  }

  const actions = el('div', { class: 'perm-actions' });
  const options = Array.isArray(event.options) ? event.options : [];

  if (options.length) {
    for (const option of options) {
      actions.append(
        el(
          'button',
          {
            class: 'btn primary small',
            type: 'button',
            onclick: () =>
              decidePermission(requestId, { approve: true, optionId: option.optionId }, actions),
          },
          option.name || option.optionId,
        ),
      );
    }
  } else {
    actions.append(
      el(
        'button',
        {
          class: 'btn primary small',
          type: 'button',
          onclick: () => decidePermission(requestId, { approve: true }, actions),
        },
        '允许',
      ),
      el(
        'button',
        {
          class: 'btn danger small',
          type: 'button',
          onclick: () => decidePermission(requestId, { approve: false }, actions),
        },
        '拒绝',
      ),
    );
  }

  card.append(actions);
  return card;
}

async function decidePermission(requestId, decision, actions) {
  const detail = state.detail;
  if (!detail || !detail.task) return;
  if (actions.dataset.busy) return;

  actions.dataset.busy = '1';
  for (const button of actions.querySelectorAll('button')) button.disabled = true;

  try {
    await api(`/api/tasks/${encodeURIComponent(detail.id)}/approve`, {
      method: 'POST',
      body: { requestId, decision },
    });
    detail.decided.add(requestId);
    toast(decision.approve === false ? '已拒绝' : '已允许', 'success');
    const chip = el('span', { class: 'chip ok' }, '已处理');
    actions.replaceWith(chip);
  } catch (error) {
    actions.dataset.busy = '';
    for (const button of actions.querySelectorAll('button')) button.disabled = false;
    toast(error.message, 'error');
  }
}

function handleLiveEvent(taskId, event) {
  const detail = state.detail;
  if (!detail || detail.id !== taskId) return;

  detail.events.push(event);

  if (event.type === 'status' && detail.task) {
    detail.task.status = event.status;
    renderDetailMeta();
    updateComposer();
  }

  const feed = $('#detailFeed');
  if (!feed) return;
  const empty = feed.querySelector('.hint.center');
  if (empty) empty.remove();

  const stick = isFeedNearBottom();
  feed.append(renderEvent(event, detail));
  if (stick) scrollFeedBottom();
}

function isFeedNearBottom() {
  const feed = $('#detailFeed');
  if (!feed) return true;
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
}

function scrollFeedBottom() {
  const feed = $('#detailFeed');
  if (feed) feed.scrollTop = feed.scrollHeight;
}

async function onCancelTask() {
  const detail = state.detail;
  if (!detail || !detail.task) return;
  if (!window.confirm('确认中止该任务？')) return;

  const button = $('#detailCancel');
  button.disabled = true;
  try {
    await api(`/api/tasks/${encodeURIComponent(detail.id)}/cancel`, { method: 'POST' });
    toast('已请求中止');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function onSendPrompt() {
  const detail = state.detail;
  if (!detail) return;

  const input = $('#detailInput');
  const button = $('#detailSend');
  const text = input.value.trim();
  if (!text) return;
  if (button.disabled) return;

  button.disabled = true;
  try {
    await api(`/api/tasks/${encodeURIComponent(detail.id)}/prompt`, {
      method: 'POST',
      body: { text },
    });
    input.value = '';
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

/* ---------------- Diff ---------------- */

function renderPatchLines(container, patch) {
  const pre = el('pre', { class: 'patch' });
  const text = String(patch || '');
  if (!text.trim()) {
    container.append(el('p', { class: 'hint' }, '（无 diff 内容）'));
    return;
  }

  for (const line of text.split('\n')) {
    let cls = 'pl ctx';
    if (line.startsWith('@@')) {
      cls = 'pl hunk';
    } else if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('new file') ||
      line.startsWith('deleted file') ||
      line.startsWith('similarity') ||
      line.startsWith('rename ')
    ) {
      cls = 'pl meta';
    } else if (line.startsWith('+')) {
      cls = 'pl add';
    } else if (line.startsWith('-')) {
      cls = 'pl del';
    }
    pre.append(el('div', { class: cls }, line.length ? line : ' '));
  }
  container.append(pre);
}

async function openDiff() {
  const detail = state.detail;
  if (!detail || !detail.task || !detail.task.projectPath) {
    toast('该任务没有可用的项目路径', 'error');
    return;
  }

  state.diff = {
    dir: detail.task.projectPath,
    scope: 'unstaged',
    files: [],
    file: 0,
    loading: true,
    error: null,
  };

  for (const chip of document.querySelectorAll('#diffScope .chip')) {
    chip.classList.toggle('active', chip.dataset.scope === 'unstaged');
  }

  show($('#drawerMask'));
  show($('#drawer'));
  $('#drawer').setAttribute('aria-hidden', 'false');
  renderDiff();
  await loadDiff();
}

function closeDiff() {
  state.diff = null;
  hide($('#drawerMask'));
  hide($('#drawer'));
  $('#drawer').setAttribute('aria-hidden', 'true');
}

async function loadDiff() {
  const diff = state.diff;
  if (!diff) return;
  diff.loading = true;
  diff.error = null;
  diff.files = [];
  renderDiff();

  try {
    const data = await api(
      `/api/diff?dir=${encodeURIComponent(diff.dir)}&scope=${encodeURIComponent(diff.scope)}`,
    );
    if (state.diff !== diff) return;
    diff.files = Array.isArray(data && data.files) ? data.files : [];
    if (diff.file >= diff.files.length) diff.file = 0;
  } catch (error) {
    if (state.diff !== diff) return;
    diff.error = error.message;
    diff.files = [];
  } finally {
    if (state.diff === diff) diff.loading = false;
  }
  if (state.diff === diff) renderDiff();
}

function renderDiff() {
  const diff = state.diff;
  const filesBox = $('#diffFiles');
  const bodyBox = $('#diffBody');
  const errorBox = $('#diffError');
  if (!filesBox || !bodyBox || !errorBox) return;

  if (diff && diff.error) {
    errorBox.textContent = diff.error;
    show(errorBox);
  } else {
    hide(errorBox);
  }

  filesBox.replaceChildren();
  bodyBox.replaceChildren();

  if (!diff) return;

  if (!diff.files.length) {
    filesBox.append(
      el('p', { class: 'hint' }, diff.loading ? '加载中…' : '没有检测到变更'),
    );
    return;
  }

  diff.files.forEach((file, index) => {
    const button = el('button', {
      class: `diff-file${index === diff.file ? ' active' : ''}`,
      type: 'button',
      onclick: () => {
        diff.file = index;
        renderDiff();
      },
    });
    button.append(el('span', { class: 'path' }, file.path));
    button.append(
      el('span', { class: 'file-stat' }, [
        el('span', { class: 'add' }, `+${file.additions || 0} `),
        el('span', { class: 'del' }, `-${file.deletions || 0}`),
      ]),
    );
    filesBox.append(button);
  });

  const selected = diff.files[diff.file];
  if (selected) renderPatchLines(bodyBox, selected.patch);
}

/* ---------------- 设置 ---------------- */

function renderSettings() {
  const body = $('#settingsBody');
  if (!body) return;
  body.replaceChildren();

  const machine = currentMachine();
  if (!machine) {
    body.append(
      emptyState('尚未添加机器', '添加机器后可查看令牌、配对与恢复历史会话。', '去添加机器', () =>
        switchView('machines'),
      ),
    );
    return;
  }

  /* 访问令牌 */
  const tokenCard = el('section', { class: 'card' });
  tokenCard.append(
    el('div', { class: 'row-between' }, [
      el('h2', { class: 'grow' }, '访问令牌'),
      el(
        'button',
        { class: 'btn ghost small', type: 'button', onclick: () => copyText(machine.token) },
        '复制',
      ),
    ]),
  );
  tokenCard.append(el('code', { class: 'token' }, machine.token));
  tokenCard.append(el('p', { class: 'hint' }, '令牌仅保存在本机浏览器 localStorage，请勿分享。'));

  const rotateButton = el(
    'button',
    { class: 'btn danger small hidden', type: 'button', onclick: rotateToken },
    '轮换 token',
  );
  tokenCard.append(rotateButton);
  detectRotate(machine).then((supported) => {
    if (supported && tokenCard.contains(rotateButton)) show(rotateButton);
  });
  body.append(tokenCard);

  /* 机器信息 */
  const cached = state.machineCache[machine.id];
  const infoCard = el('section', { class: 'card' }, [el('h2', {}, '当前机器')]);
  infoCard.append(el('div', { class: 'machine-url' }, machine.baseUrl));
  if (cached && cached.info) {
    infoCard.append(
      el('div', { class: 'machine-meta' }, [
        el('span', {}, `名称 ${cached.info.name || '—'}`),
        el('span', {}, `平台 ${cached.info.platform || '—'}`),
        el('span', {}, `版本 ${cached.info.version || '—'}`),
      ]),
    );
  } else if (cached && cached.error) {
    infoCard.append(el('div', { class: 'banner error' }, cached.error));
  }
  body.append(infoCard);

  /* 配对码 */
  const pairBase = el('input', {
    type: 'url',
    value: normalizeBaseUrl(machine.baseUrl),
    placeholder: 'http://192.168.1.10:8787',
    autocomplete: 'off',
  });
  const pairCode = el('input', {
    inputmode: 'numeric',
    placeholder: '6 位配对码',
    autocomplete: 'off',
  });
  const pairButton = el('button', { class: 'btn primary', type: 'submit' }, '配对');
  const pairForm = el('form', { class: 'form' }, [
    field('机器地址', pairBase),
    field('配对码', pairCode),
    pairButton,
  ]);
  pairForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pairButton.disabled) return;
    const code = pairCode.value.trim();
    if (!code) {
      toast('请输入配对码', 'error');
      return;
    }
    pairButton.disabled = true;
    pairButton.textContent = '配对中…';
    try {
      const data = await publicPair(pairBase.value, code);
      if (!data || !data.token) throw new Error('配对响应缺少 token');
      const added = addMachine({
        baseUrl: pairBase.value,
        token: data.token,
        name: data.machine && data.machine.name,
      });
      if (data.machine) {
        state.machineCache[added.id] = { info: data.machine, at: Date.now() };
      }
      state.selectedId = added.id;
      localStorage.setItem(SELECTED_KEY, added.id);
      resetPerMachineCaches();
      pairCode.value = '';
      toast('配对成功', 'success');
      connectWs();
      await loadMachine();
      switchView('tasks');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      pairButton.disabled = false;
      pairButton.textContent = '配对';
    }
  });
  const pairCard = el('section', { class: 'card' }, [
    el('h2', {}, '使用配对码添加'),
    el('p', { class: 'hint' }, '在目标机器执行 traedeck pair 获取一次性配对码（5 分钟内有效）。'),
    pairForm,
  ]);
  body.append(pairCard);

  /* 可恢复会话 */
  const resumeCard = el('section', { class: 'card' }, [el('h2', {}, '恢复历史会话')]);
  const resumeProject = el('select', {});
  const loadButton = el(
    'button',
    { class: 'btn ghost small', type: 'button' },
    '加载可恢复会话',
  );
  const resumeList = el('div', { class: 'list' });

  resumeCard.append(field('项目路径', resumeProject));
  resumeCard.append(
    el('div', { class: 'row-between' }, [
      el('p', { class: 'hint grow' }, '恢复 traecli 历史会话需要选择项目路径。'),
      loadButton,
    ]),
  );
  resumeCard.append(resumeList);
  body.append(resumeCard);

  const prepareResume = async (force = false) => {
    try {
      const projects = await loadProjects(force);
      const previous = resumeProject.value;
      fillProjectSelect(resumeProject, projects, '选择项目路径');
      if (previous) resumeProject.value = previous;
    } catch (error) {
      toast(error.message, 'error');
    }
    await fetchResumable();
    renderResumable(resumeList, resumeProject);
  };

  loadButton.addEventListener('click', () => {
    if (loadButton.disabled) return;
    loadButton.disabled = true;
    prepareResume(true).finally(() => {
      loadButton.disabled = false;
    });
  });

  prepareResume(false).catch(() => {});

  /* 关于 */
  body.append(
    el('section', { class: 'card' }, [
      el('h2', {}, '关于'),
      el('p', { class: 'hint' }, 'TraeDeck 移动端 PWA · 局域网内控制 Trae，不经过云端中转。'),
    ]),
  );
}

function field(labelText, control) {
  return el('label', {}, [el('span', { class: 'label-text' }, labelText), control]);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast('已复制', 'success');
      return;
    }
  } catch {
    /* 降级到 execCommand */
  }

  const area = el('textarea', { class: 'hidden-area' });
  area.value = text;
  document.body.append(area);
  area.select();
  try {
    document.execCommand('copy');
    toast('已复制', 'success');
  } catch {
    toast('复制失败，请手动选择', 'error');
  }
  area.remove();
}

async function detectRotate(machine) {
  if (Object.prototype.hasOwnProperty.call(state.rotateSupport, machine.id)) {
    return state.rotateSupport[machine.id];
  }

  let supported = false;
  try {
    const response = await fetch(`${normalizeBaseUrl(machine.baseUrl)}/api/token/rotate`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${machine.token}` },
      cache: 'no-store',
    });
    supported = ![404, 405, 501].includes(response.status);
  } catch {
    supported = false;
  }

  state.rotateSupport[machine.id] = supported;
  return supported;
}

async function rotateToken() {
  const machine = currentMachine();
  if (!machine) return;
  if (rotateToken.busy) return;
  if (!window.confirm('轮换后旧 token 立即失效，需要用新 token 重新连接。继续？')) return;

  rotateToken.busy = true;
  try {
    const { data } = await request(machine, '/api/token/rotate', { method: 'POST' });
    const token = data && (data.token || data.value);
    if (!token) throw new ApiError('服务端未返回新 token', 500);
    machine.token = String(token);
    saveMachines();
    toast('token 已轮换', 'success');
    renderSettings();
    connectWs();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    rotateToken.busy = false;
  }
}

async function fetchResumable() {
  try {
    const data = await api('/api/resumable');
    state.resumable = Array.isArray(data) ? data : [];
  } catch (error) {
    state.resumable = [];
    toast(error.message, 'error');
  }
  return state.resumable;
}

function renderResumable(container, projectSelect) {
  container.replaceChildren();
  if (!state.resumable.length) {
    container.append(el('p', { class: 'hint' }, '没有可恢复的会话。'));
    return;
  }

  for (const session of state.resumable) {
    if (!session || !session.sessionId) continue;
    const item = el('div', { class: 'resume-item' });
    item.append(
      el('div', { class: 'grow' }, [
        el('div', { class: 'resume-title' }, session.title || session.sessionId),
        el(
          'div',
          { class: 'hint' },
          `${session.sessionId}${session.updatedAt ? ` · ${relTime(session.updatedAt)}` : ''}`,
        ),
      ]),
    );

    const button = el('button', { class: 'btn ghost small', type: 'button' }, '恢复');
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      const projectPath = projectSelect.value || session.projectPath || '';
      if (!projectPath) {
        toast('请先选择项目路径', 'error');
        return;
      }

      button.disabled = true;
      button.textContent = '恢复中…';
      try {
        const task = await api(
          `/api/resumable/${encodeURIComponent(session.sessionId)}/resume`,
          { method: 'POST', body: { projectPath } },
        );
        toast('已恢复会话', 'success');
        await refreshTasks(true);
        if (task && task.id) openDetail(task.id);
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        button.disabled = false;
        button.textContent = '恢复';
      }
    });

    item.append(button);
    container.append(item);
  }
}

/* ---------------- 机器切换菜单 ---------------- */

function renderMachineMenu() {
  const list = $('#machineMenuList');
  if (!list) return;
  list.replaceChildren();

  if (!state.machines.length) {
    list.append(el('p', { class: 'hint' }, '暂无机器'));
    return;
  }

  for (const machine of state.machines) {
    const isCurrent = machine.id === state.selectedId;
    const item = el('button', {
      class: `menu-item${isCurrent ? ' active' : ''}`,
      type: 'button',
    });
    item.append(
      el('span', {
        class: `dot ${isCurrent && wsState.status === 'on' ? 'on' : isCurrent ? 'connecting' : ''}`,
      }),
      el('span', { class: 'grow' }, machineLabel(machine)),
      el('span', { class: 'hint' }, isCurrent ? '当前' : ''),
    );
    item.addEventListener('click', () => {
      hide($('#machineMenu'));
      selectMachine(machine.id);
    });
    list.append(item);
  }
}

/* ---------------- 空状态 ---------------- */

function emptyState(title, detail, actionLabel, action) {
  const box = el('div', { class: 'empty' }, [
    el('div', { class: 'empty-title' }, title),
    detail ? el('div', {}, detail) : null,
  ]);
  if (actionLabel && typeof action === 'function') {
    box.append(el('button', { class: 'btn primary small', type: 'button', onclick: action }, actionLabel));
  }
  return box;
}

/* ---------------- 事件绑定 ---------------- */

function bind() {
  for (const button of document.querySelectorAll('.tabbar button')) {
    button.addEventListener('click', () => switchView(button.dataset.view));
  }

  $('#machineSwitcher').addEventListener('click', () => {
    renderMachineMenu();
    show($('#machineMenu'));
  });
  $('#machineMenuClose').addEventListener('click', () => hide($('#machineMenu')));
  $('#machineMenuManage').addEventListener('click', () => {
    hide($('#machineMenu'));
    switchView('machines');
  });

  $('#addMachineForm').addEventListener('submit', onAddMachine);
  $('#discoverBtn').addEventListener('click', onDiscover);
  $('#refreshMachines').addEventListener('click', () => loadAllMachineInfo());

  for (const chip of document.querySelectorAll('#filterBar .chip')) {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter || 'all';
      for (const other of document.querySelectorAll('#filterBar .chip')) {
        other.classList.toggle('active', other === chip);
      }
      refreshTasks(false);
    });
  }

  $('#refreshTasks').addEventListener('click', () => refreshTasks(false));
  $('#newTaskToggle').addEventListener('click', toggleNewTaskForm);
  $('#cancelNewTask').addEventListener('click', () => hide($('#newTaskForm')));
  $('#newTaskForm').addEventListener('submit', onCreateTask);
  $('#backendSelect').addEventListener('change', updateBackendHint);

  $('#detailBack').addEventListener('click', closeDetail);
  $('#detailCancel').addEventListener('click', onCancelTask);
  $('#detailSend').addEventListener('click', onSendPrompt);
  $('#detailDiff').addEventListener('click', openDiff);
  $('#detailInput').addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      onSendPrompt();
    }
  });
  $('#detailFeed').addEventListener('scroll', () => {
    if (state.detail) state.detail.stick = isFeedNearBottom();
  });

  $('#drawerClose').addEventListener('click', closeDiff);
  $('#drawerMask').addEventListener('click', closeDiff);
  for (const chip of document.querySelectorAll('#diffScope .chip')) {
    chip.addEventListener('click', () => {
      if (!state.diff) return;
      state.diff.scope = chip.dataset.scope || 'unstaged';
      state.diff.file = 0;
      for (const other of document.querySelectorAll('#diffScope .chip')) {
        other.classList.toggle('active', other === chip);
      }
      loadDiff();
    });
  }
}

/* ---------------- Service Worker ---------------- */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      /* 静态预览或非安全上下文下注册失败时忽略 */
    });
  });
}

boot();
